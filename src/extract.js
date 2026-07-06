const MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage']

// WhatsApp wraps real content in these envelopes (disappearing / view-once / doc-with-caption).
function unwrap(message) {
  if (!message) return message
  if (message.ephemeralMessage) return unwrap(message.ephemeralMessage.message)
  if (message.viewOnceMessage) return unwrap(message.viewOnceMessage.message)
  if (message.viewOnceMessageV2) return unwrap(message.viewOnceMessageV2.message)
  if (message.viewOnceMessageV2Extension) return unwrap(message.viewOnceMessageV2Extension.message)
  if (message.documentWithCaptionMessage) return unwrap(message.documentWithCaptionMessage.message)
  return message
}

export function toNumberTs(v) {
  if (v == null) return null
  if (typeof v === 'number') return v
  if (typeof v.toNumber === 'function') return v.toNumber()
  return Number(v)
}

export function getAuthorJid(rawMessage, ownJid) {
  const key = rawMessage.key
  if (key.fromMe) return ownJid
  // WebMessageInfo porte `participant` à sa racine (pas seulement dans `key`) pour les messages
  // de groupe restitués via l'historique ; sans ce fallback, l'auteur retombe sur remoteJid
  // (= l'id du groupe lui-même), perdant à la fois l'identité réelle et toute résolution de nom.
  return key.participant || rawMessage.participant || key.remoteJid
}

export function getReaction(rawMessage) {
  const message = unwrap(rawMessage.message)
  if (!message?.reactionMessage) return null
  const r = message.reactionMessage
  return {
    targetChatId: r.key?.remoteJid,
    targetMessageId: r.key?.id,
    emoji: r.text || '',
    timestamp: r.senderTimestampMs != null ? Math.floor(toNumberTs(r.senderTimestampMs) / 1000) : toNumberTs(rawMessage.messageTimestamp),
  }
}

// Réactions historiques : WebMessageInfo porte un champ `reactions` (au niveau du message lui-même,
// pas dans `.message`) listant qui a réagi à CE message. C'est ainsi que WhatsApp restitue les
// réactions déjà existantes lors d'une synchro d'historique (elles n'arrivent jamais via reactionMessage).
export function getEmbeddedReactions(rawMessage, ownJid) {
  const list = rawMessage.reactions
  if (!Array.isArray(list) || list.length === 0) return []
  return list.map((r) => {
    const authorKey = r.key || {}
    const authorJid = authorKey.fromMe ? ownJid : authorKey.participant || authorKey.remoteJid
    return {
      targetChatId: rawMessage.key?.remoteJid,
      targetMessageId: rawMessage.key?.id,
      authorJid,
      emoji: r.text || '',
      timestamp: r.senderTimestampMs != null ? Math.floor(toNumberTs(r.senderTimestampMs) / 1000) : null,
    }
  })
}

// Réactions "live" : Baileys les exclut de messages.upsert et les émet via l'événement dédié
// 'messages.reaction', avec `key` = message ciblé et `reaction.key` = message (auteur) qui réagit.
export function extractLiveReaction({ key, reaction }, ownJid) {
  if (!reaction) return null
  const authorKey = reaction.key || {}
  const authorJid = authorKey.fromMe ? ownJid : authorKey.participant || authorKey.remoteJid
  return {
    targetChatId: key?.remoteJid,
    targetMessageId: key?.id,
    authorJid,
    emoji: reaction.text || '',
    timestamp: reaction.senderTimestampMs != null ? Math.floor(toNumberTs(reaction.senderTimestampMs) / 1000) : null,
  }
}

export function getMediaType(rawMessage) {
  const message = unwrap(rawMessage.message)
  if (!message) return null
  return MEDIA_TYPES.find((t) => message[t]) || null
}

export function extractContent(rawMessage) {
  const message = unwrap(rawMessage.message)
  if (!message) return { type: 'unknown', text: null, quotedId: null, mimetype: null }

  if (message.conversation != null) {
    return { type: 'text', text: message.conversation, quotedId: null, mimetype: null }
  }
  if (message.extendedTextMessage) {
    return {
      type: 'text',
      text: message.extendedTextMessage.text ?? null,
      quotedId: message.extendedTextMessage.contextInfo?.stanzaId || null,
      mimetype: null,
    }
  }
  if (message.imageMessage) {
    return { type: 'image', text: message.imageMessage.caption || null, quotedId: null, mimetype: message.imageMessage.mimetype }
  }
  if (message.videoMessage) {
    return { type: 'video', text: message.videoMessage.caption || null, quotedId: null, mimetype: message.videoMessage.mimetype }
  }
  if (message.audioMessage) {
    return {
      type: message.audioMessage.ptt ? 'voice' : 'audio',
      text: null,
      quotedId: null,
      mimetype: message.audioMessage.mimetype,
    }
  }
  if (message.documentMessage) {
    return {
      type: 'document',
      text: message.documentMessage.caption || message.documentMessage.fileName || null,
      quotedId: null,
      mimetype: message.documentMessage.mimetype,
    }
  }
  if (message.stickerMessage) {
    return { type: 'sticker', text: null, quotedId: null, mimetype: message.stickerMessage.mimetype }
  }
  if (message.locationMessage) {
    const l = message.locationMessage
    return { type: 'location', text: `${l.degreesLatitude},${l.degreesLongitude} ${l.name || ''}`.trim(), quotedId: null, mimetype: null }
  }
  if (message.contactMessage) {
    return { type: 'contact', text: message.contactMessage.displayName || null, quotedId: null, mimetype: null }
  }
  if (message.pollCreationMessage) {
    const p = message.pollCreationMessage
    return { type: 'poll', text: p.name || null, quotedId: null, mimetype: null }
  }
  if (message.protocolMessage) {
    return { type: 'protocol', text: null, quotedId: null, mimetype: null }
  }

  const [firstKey] = Object.keys(message)
  return { type: firstKey || 'unknown', text: null, quotedId: null, mimetype: null }
}
