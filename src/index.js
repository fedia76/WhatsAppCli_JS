import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { downloadMediaMessage } from '@whiskeysockets/baileys'

import { connectWhatsApp } from './wa.js'
import { openDb, makeRepo } from './db.js'
import {
  extractContent,
  extractLiveReaction,
  getAuthorJid,
  getEmbeddedReactions,
  getMediaType,
  getReaction,
  toNumberTs,
} from './extract.js'

const AUTH_DIR = 'auth'
const MEDIA_DIR = 'media'
const MAX_HISTORY_BATCHES = 200
const HISTORY_BATCH_SIZE = 50
const HISTORY_BATCH_TIMEOUT_MS = 25000
const MAX_BATCH_RETRIES = 3
const NOOP_LOGGER = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }

const db = openDb('whatsapp.db')
const repo = makeRepo(db)
const historyEvents = new EventEmitter()
const mediaChatIds = new Set() // conversations pour lesquelles le téléchargement des médias est activé (opt-in)

const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
const ask = (question) => rl.question(question)

function stripDeviceSuffix(jid) {
  if (!jid) return jid
  const at = jid.indexOf('@')
  const colon = jid.indexOf(':')
  return colon !== -1 && colon < at ? jid.slice(0, colon) + jid.slice(at) : jid
}

// WhatsApp ne se liste jamais soi-même comme "contact" : sans ça, ses propres messages/réactions
// (très fréquents) ne résolvent jamais de nom alors qu'on le connaît (sock.user.name).
function saveSelfContact(sock) {
  const me = sock.user
  if (!me?.id) return
  const jid = stripDeviceSuffix(me.id)
  repo.upsertContact.run({ jid, name: me.name || null, raw_json: JSON.stringify(me) })
  if (me.lid) repo.upsertLidMapping.run(stripDeviceSuffix(me.lid), jid)
}

function sanitize(id) {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_')
}

// --- persist a single WAMessage-like object (from history sync or live upsert) ---
function saveReaction({ targetChatId, targetMessageId, authorJid, emoji, timestamp }, rawEventObject) {
  if (!targetMessageId || !authorJid) return
  if (!emoji) {
    repo.removeReaction.run(targetMessageId, targetChatId, authorJid)
  } else {
    repo.upsertReaction.run({
      message_id: targetMessageId,
      chat_id: targetChatId,
      author_jid: authorJid,
      emoji,
      timestamp,
      raw_json: JSON.stringify(rawEventObject),
    })
  }
  historyEvents.emit(`sync:${targetChatId}`)
}

async function processMessage(sock, rawMessage) {
  const chatId = rawMessage.key?.remoteJid
  if (!chatId || chatId === 'status@broadcast') return

  // réactions déjà existantes portées par le message historique lui-même (champ `reactions`)
  for (const embedded of getEmbeddedReactions(rawMessage, sock.user?.id)) {
    saveReaction(embedded, rawMessage)
  }

  // rare, mais certaines réactions historiques (hors flux live) arrivent encore sous cette forme
  const reaction = getReaction(rawMessage)
  if (reaction && reaction.targetMessageId) {
    const authorJid = getAuthorJid(rawMessage, sock.user?.id)
    saveReaction({ ...reaction, authorJid }, rawMessage)
    return
  }

  const content = extractContent(rawMessage)
  const mediaType = getMediaType(rawMessage)
  const senderJid = getAuthorJid(rawMessage, sock.user?.id)
  const timestamp = toNumberTs(rawMessage.messageTimestamp)

  repo.insertMessage.run({
    id: rawMessage.key.id,
    chat_id: chatId,
    sender_jid: senderJid,
    sender_name: rawMessage.pushName || null,
    from_me: rawMessage.key.fromMe ? 1 : 0,
    timestamp,
    type: content.type,
    text: content.text,
    quoted_id: content.quotedId,
    media_type: mediaType,
    media_mimetype: content.mimetype,
    media_path: null,
    raw_json: JSON.stringify(rawMessage),
  })
  repo.touchChatTimestamp.run(timestamp, chatId)

  if (mediaType && mediaChatIds.has(chatId)) {
    await downloadAndSaveMedia(sock, rawMessage, chatId)
  }

  historyEvents.emit(`sync:${chatId}`)
}

// les URLs de média whatsapp expirent (voir "oe=" dans le lien) ; pour un vieux message il faut
// souvent redemander une URL fraîche. Le ré-upload auto de Baileys ne se déclenche jamais ici
// (il teste error.status, qui n'existe pas sur les erreurs Boom qu'il lève lui-même — seul
// error.output.statusCode est renseigné), donc on le refait nous-mêmes.
async function downloadMediaWithReupload(sock, rawMessage) {
  try {
    return await downloadMediaMessage(rawMessage, 'buffer', {}, { logger: NOOP_LOGGER, reuploadRequest: sock.updateMediaMessage })
  } catch (err) {
    if (![404, 410].includes(err?.output?.statusCode)) throw err
    const refreshed = await sock.updateMediaMessage(rawMessage)
    return downloadMediaMessage(refreshed, 'buffer', {}, { logger: NOOP_LOGGER, reuploadRequest: sock.updateMediaMessage })
  }
}

async function downloadAndSaveMedia(sock, rawMessage, chatId) {
  try {
    const buffer = await downloadMediaWithReupload(sock, rawMessage)
    const content = extractContent(rawMessage)
    const ext = content.mimetype ? content.mimetype.split(';')[0].split('/')[1] : 'bin'
    const dir = path.join(MEDIA_DIR, sanitize(chatId))
    fs.mkdirSync(dir, { recursive: true })
    const filePath = path.join(dir, `${sanitize(rawMessage.key.id)}.${ext}`)
    fs.writeFileSync(filePath, buffer)
    repo.setMediaPath.run(filePath, rawMessage.key.id, chatId)
  } catch (err) {
    console.warn(`  ! échec téléchargement média (${rawMessage.key.id}): ${err.message}`)
  }
}

// re-download media for messages stored before their chat was marked "detail"
async function backfillMedia(sock, chatId) {
  const rows = repo.pendingMedia.all(chatId)
  for (const row of rows) {
    const rawMessage = JSON.parse(row.raw_json, (key, value) => {
      if (value && value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data)
      return value
    })
    await downloadAndSaveMedia(sock, rawMessage, chatId)
  }
}

function waitForEvent(emitter, name, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      emitter.off(name, onEvent)
      resolve(false)
    }, timeoutMs)
    function onEvent() {
      clearTimeout(timer)
      emitter.off(name, onEvent)
      resolve(true)
    }
    emitter.once(name, onEvent)
  })
}

async function deepFetchHistory(sock, chatId) {
  for (let i = 0; i < MAX_HISTORY_BATCHES; i++) {
    const oldest = repo.oldestMessage.get(chatId)
    if (!oldest) break

    const key = { remoteJid: chatId, id: oldest.id, fromMe: !!oldest.from_me }

    // fetchMessageHistory relaie la demande à ton téléphone (source de vérité de l'historique) ;
    // un silence peut être transitoire (veille, réseau) plutôt qu'une vraie fin d'historique, donc
    // on retente plusieurs fois avant d'abandonner ce lot.
    let received = false
    for (let attempt = 1; attempt <= MAX_BATCH_RETRIES && !received; attempt++) {
      try {
        // fetchMessageHistory attend un timestamp en millisecondes, alors que `timestamp` est stocké en secondes
        await sock.fetchMessageHistory(HISTORY_BATCH_SIZE, key, oldest.timestamp * 1000)
      } catch (err) {
        console.warn(`  ! impossible de récupérer plus d'historique: ${err.message}`)
        return
      }
      received = await waitForEvent(historyEvents, `sync:${chatId}`, HISTORY_BATCH_TIMEOUT_MS)
      if (!received && attempt < MAX_BATCH_RETRIES) {
        console.log(`  lot ${i + 1}, tentative ${attempt}/${MAX_BATCH_RETRIES} : pas de réponse du téléphone, nouvel essai...`)
      }
    }

    const newOldest = repo.oldestMessage.get(chatId)
    const total = repo.countMessages.get(chatId).n
    console.log(`  lot ${i + 1}: ${received ? 'réponse reçue' : 'AUCUNE réponse après plusieurs tentatives'} — ${total} message(s) au total`)
    if (!received || !newOldest || newOldest.timestamp >= oldest.timestamp) break // plus rien de plus ancien à récupérer, ou téléphone injoignable
  }
}

// un contact WhatsApp peut porter à la fois un id "lid" (@lid) et "pn" (numéro de téléphone) ;
// on retient le lien entre les deux pour pouvoir retrouver un nom quel que soit le jid rencontré.
function saveContact(contact) {
  repo.upsertContact.run({
    jid: contact.id,
    name: contact.name || contact.notify || null,
    raw_json: JSON.stringify(contact),
  })
  const lid = contact.lid || (contact.id?.endsWith('@lid') ? contact.id : null)
  const pn = contact.phoneNumber || (contact.id?.endsWith('@s.whatsapp.net') ? contact.id : null)
  if (lid && pn) repo.upsertLidMapping.run(lid, pn)
}

// attaché à chaque socket créé (y compris les tentatives intermédiaires avant reconnexion sur code 515)
function attachHandlers(sock) {
  sock.ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings }) => {
    for (const chat of chats || []) {
      repo.upsertChat.run({
        id: chat.id,
        name: chat.name || null,
        is_group: chat.id.endsWith('@g.us') ? 1 : 0,
        unread_count: chat.unreadCount ?? null,
        last_message_ts: toNumberTs(chat.conversationTimestamp),
        raw_json: JSON.stringify(chat),
      })
    }
    for (const contact of contacts || []) {
      saveContact(contact)
    }
    for (const mapping of lidPnMappings || []) {
      if (mapping.lid && mapping.pn) repo.upsertLidMapping.run(mapping.lid, mapping.pn)
    }
    for (const message of messages || []) {
      processMessage(sock, message).catch((err) => console.warn(`  ! erreur message historique: ${err.message}`))
    }
  })

  sock.ev.on('messages.upsert', ({ messages }) => {
    for (const message of messages) {
      // s'assure que la conversation existe dans la table chats même sans sync initial
      const chatId = message.key?.remoteJid
      if (chatId && chatId !== 'status@broadcast') {
        repo.upsertChat.run({
          id: chatId,
          name: null,
          is_group: chatId.endsWith('@g.us') ? 1 : 0,
          unread_count: null,
          last_message_ts: toNumberTs(message.messageTimestamp),
          raw_json: JSON.stringify({ id: chatId }),
        })
      }
      processMessage(sock, message).catch((err) => console.warn(`  ! erreur message: ${err.message}`))
    }
  })

  sock.ev.on('contacts.upsert', (contacts) => {
    for (const contact of contacts) saveContact(contact)
  })
  sock.ev.on('contacts.update', (contacts) => {
    for (const contact of contacts) saveContact(contact)
  })

  // les réactions "live" ne passent pas par messages.upsert : Baileys les émet séparément ici
  sock.ev.on('messages.reaction', (reactions) => {
    for (const r of reactions) {
      const parsed = extractLiveReaction(r, sock.user?.id)
      if (parsed) saveReaction(parsed, r)
    }
  })
}

// les messages déjà archivés avant l'ajout de l'extraction des réactions portent quand même le champ
// `reactions` dans leur raw_json : on peut le relire sans redemander quoi que ce soit à WhatsApp
function backfillReactionsFromRawJson(ownJid) {
  const rows = repo.messagesWithReactionField.all()
  let count = 0
  for (const row of rows) {
    const rawMessage = JSON.parse(row.raw_json)
    for (const embedded of getEmbeddedReactions(rawMessage, ownJid)) {
      saveReaction(embedded, rawMessage)
      count++
    }
  }
  if (count > 0) {
    console.log(`Rétro-extraction : ${count} réaction(s) retrouvée(s) dans des messages déjà archivés.`)
  }
}

// même logique pour les liens lid<->numéro déjà présents dans les contacts stockés
function backfillLidMappings() {
  const rows = repo.contactsWithLidField.all()
  let count = 0
  for (const row of rows) {
    const contact = JSON.parse(row.raw_json)
    const lid = contact.lid || (contact.id?.endsWith('@lid') ? contact.id : null)
    const pn = contact.phoneNumber || (contact.id?.endsWith('@s.whatsapp.net') ? contact.id : null)
    if (lid && pn) {
      repo.upsertLidMapping.run(lid, pn)
      count++
    }
  }
  if (count > 0) {
    console.log(`Rétro-extraction : ${count} correspondance(s) lid/numéro retrouvée(s).`)
  }
}

async function main() {
  console.log('Connexion à WhatsApp...')

  const sock = await connectWhatsApp({
    authDir: AUTH_DIR,
    askPhoneNumber: () => ask('Numéro de téléphone (avec indicatif pays, ex: 33612345678) : '),
    onSocketCreated: attachHandlers,
  })

  console.log('Connecté.')
  saveSelfContact(sock)
  backfillLidMappings()
  //backfillReactionsFromRawJson(sock.user?.id)

  console.log('Synchronisation des conversations en cours...')
  // laisse le temps à la rafale initiale de messaging-history.set d'arriver
  await new Promise((resolve) => setTimeout(resolve, 12000))

  const chats = repo.listChats.all()
  if (chats.length === 0) {
    console.log("Aucune conversation reçue pour l'instant. Réessayez de relancer le script dans quelques secondes.")
  } else {
    console.log(`\n${chats.length} conversation(s) trouvée(s) :\n`)
    chats.forEach((chat, i) => {
      const count = repo.countMessages.get(chat.id).n
      const label = chat.name || chat.id
      console.log(`  [${i + 1}] ${label}${chat.is_group ? ' [groupe]' : ''} — ${count} message(s) déjà connus`)
    })

    const answer = await ask(
      '\nQuelles conversations archiver en détail (historique complet) ? Numéros séparés par virgule, "all", ou vide pour aucune : '
    )

    let selectedChats = []
    if (answer.trim().toLowerCase() === 'all') {
      selectedChats = chats
    } else if (answer.trim() !== '') {
      const indices = answer.split(',').map((s) => parseInt(s.trim(), 10) - 1)
      selectedChats = indices.filter((i) => i >= 0 && i < chats.length).map((i) => chats[i])
    }

    let downloadMedia = false
    if (selectedChats.length > 0) {
      const mediaAnswer = await ask(
        'Télécharger aussi les médias (images, vidéos, audios, documents, stickers) de ces conversations ? Cela peut être volumineux et long. (o/N) : '
      )
      downloadMedia = /^o(ui)?$/i.test(mediaAnswer.trim())
    }

    for (const chat of selectedChats) {
      console.log(`\n--- ${chat.name || chat.id} : récupération de l'historique complet ---`)
      // le téléchargement média ne s'active qu'après le deep fetch : sinon, un média rencontré
      // en plein milieu d'un lot d'historique introduit un await, ce qui laisse deepFetchHistory
      // reprendre la main avant que tout le lot soit inséré (l'attente ne guette que le tout
      // premier message traité), faussant la détection de fin d'historique et cassant la synchro.
      await deepFetchHistory(sock, chat.id)
      if (downloadMedia) {
        mediaChatIds.add(chat.id)
        console.log(`  téléchargement des médias...`)
        await backfillMedia(sock, chat.id)
      }
      repo.markChatSynced.run(chat.id)
      console.log(`  terminé : ${repo.countMessages.get(chat.id).n} message(s) au total.`)
    }
  }

  console.log('\nArchivage terminé. Base de données : whatsapp.db')
  sock.end(undefined)
  rl.close()
  db.close()
  process.exit(0)
}

main().catch((err) => {
  console.error("Erreur fatale :", err)
  process.exit(1)
})
