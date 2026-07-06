import Database from 'better-sqlite3'

export function openDb(file = 'whatsapp.db') {
  const db = new Database(file)
  db.pragma('journal_mode = WAL')

  db.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      id              TEXT PRIMARY KEY,
      name            TEXT,
      is_group        INTEGER,
      unread_count    INTEGER,
      last_message_ts INTEGER,
      synced_detail   INTEGER DEFAULT 0,
      raw_json        TEXT
    );

    CREATE TABLE IF NOT EXISTS contacts (
      jid      TEXT PRIMARY KEY,
      name     TEXT,
      raw_json TEXT
    );

    CREATE TABLE IF NOT EXISTS messages (
      id             TEXT NOT NULL,
      chat_id        TEXT NOT NULL,
      sender_jid     TEXT,
      sender_name    TEXT,
      from_me        INTEGER,
      timestamp      INTEGER,
      type           TEXT,
      text           TEXT,
      quoted_id      TEXT,
      media_type     TEXT,
      media_mimetype TEXT,
      media_path     TEXT,
      raw_json       TEXT,
      PRIMARY KEY (id, chat_id)
    );

    CREATE TABLE IF NOT EXISTS reactions (
      message_id TEXT NOT NULL,
      chat_id    TEXT NOT NULL,
      author_jid TEXT NOT NULL,
      emoji      TEXT,
      timestamp  INTEGER,
      raw_json   TEXT,
      PRIMARY KEY (message_id, chat_id, author_jid)
    );

    -- WhatsApp identifie de plus en plus les participants de groupe par un "lid" (privacy id)
    -- plutôt que par leur numéro de téléphone ; cette table permet de relier les deux.
    CREATE TABLE IF NOT EXISTS lid_mappings (
      lid TEXT PRIMARY KEY,
      pn  TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id);
    CREATE INDEX IF NOT EXISTS idx_reactions_target ON reactions(message_id, chat_id);

    -- DROP+CREATE (pas IF NOT EXISTS) : ces vues sont recréées à chaque démarrage pour repartir
    -- de zéro sur leur définition (ex: retrait de la dépendance à la fonction custom normalize_jid,
    -- invisible depuis un client SQLite externe comme DB Browser).
    DROP VIEW IF EXISTS messages_readable;
    DROP VIEW IF EXISTS reactions_readable;
    DROP VIEW IF EXISTS contact_names;

    -- résout un jid (numéro ou lid) vers un nom de contact connu, dans un sens ou dans l'autre
    CREATE VIEW contact_names AS
      SELECT jid, name FROM contacts WHERE name IS NOT NULL
      UNION
      SELECT lm.lid AS jid, c.name AS name
      FROM lid_mappings lm JOIN contacts c ON c.jid = lm.pn
      WHERE c.name IS NOT NULL
      UNION
      SELECT lm.pn AS jid, c.name AS name
      FROM lid_mappings lm JOIN contacts c ON c.jid = lm.lid
      WHERE c.name IS NOT NULL;

    CREATE VIEW messages_readable AS
      SELECT m.*, COALESCE(cn.name, m.sender_name, m.sender_jid) AS sender_display_name
      FROM messages m
      LEFT JOIN contact_names cn ON cn.jid = (
        -- retire le suffixe d'appareil ("user:12@domain" -> "user@domain") absent des tables
        -- contacts/lid_mappings ; en SQL pur pour rester lisible par n'importe quel client SQLite.
        CASE WHEN instr(m.sender_jid, ':') > 0 AND instr(m.sender_jid, ':') < instr(m.sender_jid, '@')
          THEN substr(m.sender_jid, 1, instr(m.sender_jid, ':') - 1) || substr(m.sender_jid, instr(m.sender_jid, '@'))
          ELSE m.sender_jid
        END
      );

    CREATE VIEW reactions_readable AS
      SELECT r.*, COALESCE(cn.name, r.author_jid) AS author_display_name
      FROM reactions r
      LEFT JOIN contact_names cn ON cn.jid = (
        CASE WHEN instr(r.author_jid, ':') > 0 AND instr(r.author_jid, ':') < instr(r.author_jid, '@')
          THEN substr(r.author_jid, 1, instr(r.author_jid, ':') - 1) || substr(r.author_jid, instr(r.author_jid, '@'))
          ELSE r.author_jid
        END
      );
  `)

  return db
}

export function makeRepo(db) {
  const upsertChat = db.prepare(`
    INSERT INTO chats (id, name, is_group, unread_count, last_message_ts, raw_json)
    VALUES (@id, @name, @is_group, @unread_count, @last_message_ts, @raw_json)
    ON CONFLICT(id) DO UPDATE SET
      name            = COALESCE(excluded.name, chats.name),
      unread_count    = COALESCE(excluded.unread_count, chats.unread_count),
      last_message_ts = MAX(COALESCE(excluded.last_message_ts, 0), COALESCE(chats.last_message_ts, 0)),
      raw_json        = excluded.raw_json
  `)

  const touchChatTimestamp = db.prepare(`
    UPDATE chats SET last_message_ts = MAX(COALESCE(last_message_ts, 0), ?) WHERE id = ?
  `)

  const markChatSynced = db.prepare(`UPDATE chats SET synced_detail = 1 WHERE id = ?`)

  const upsertContact = db.prepare(`
    INSERT INTO contacts (jid, name, raw_json)
    VALUES (@jid, @name, @raw_json)
    ON CONFLICT(jid) DO UPDATE SET
      name     = COALESCE(excluded.name, contacts.name),
      raw_json = excluded.raw_json
  `)

  const upsertLidMapping = db.prepare(`
    INSERT INTO lid_mappings (lid, pn) VALUES (?, ?)
    ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn
  `)

  const insertMessage = db.prepare(`
    INSERT INTO messages (id, chat_id, sender_jid, sender_name, from_me, timestamp, type, text, quoted_id, media_type, media_mimetype, media_path, raw_json)
    VALUES (@id, @chat_id, @sender_jid, @sender_name, @from_me, @timestamp, @type, @text, @quoted_id, @media_type, @media_mimetype, @media_path, @raw_json)
    ON CONFLICT(id, chat_id) DO UPDATE SET
      text       = excluded.text,
      media_path = COALESCE(excluded.media_path, messages.media_path),
      raw_json   = excluded.raw_json
  `)

  const setMediaPath = db.prepare(`UPDATE messages SET media_path = ? WHERE id = ? AND chat_id = ?`)

  const upsertReaction = db.prepare(`
    INSERT INTO reactions (message_id, chat_id, author_jid, emoji, timestamp, raw_json)
    VALUES (@message_id, @chat_id, @author_jid, @emoji, @timestamp, @raw_json)
    ON CONFLICT(message_id, chat_id, author_jid) DO UPDATE SET
      emoji     = excluded.emoji,
      timestamp = excluded.timestamp,
      raw_json  = excluded.raw_json
  `)

  const removeReaction = db.prepare(`
    DELETE FROM reactions WHERE message_id = ? AND chat_id = ? AND author_jid = ?
  `)

  const listChats = db.prepare(`SELECT * FROM chats ORDER BY last_message_ts DESC`)
  const oldestMessage = db.prepare(`
    SELECT id, from_me, timestamp FROM messages WHERE chat_id = ? ORDER BY timestamp ASC LIMIT 1
  `)
  const countMessages = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?`)
  const pendingMedia = db.prepare(`
    SELECT id, raw_json FROM messages WHERE chat_id = ? AND media_type IS NOT NULL AND media_path IS NULL
  `)
  // pré-filtre texte grossier (pas d'index possible sur LIKE '%...%') avant de parser le JSON candidat
  const messagesWithReactionField = db.prepare(`
    SELECT id, chat_id, raw_json FROM messages WHERE raw_json LIKE '%"reactions":[%'
  `)
  const contactsWithLidField = db.prepare(`
    SELECT raw_json FROM contacts WHERE raw_json LIKE '%"lid":%' OR raw_json LIKE '%"phoneNumber":%'
  `)

  return {
    upsertChat,
    touchChatTimestamp,
    markChatSynced,
    upsertContact,
    upsertLidMapping,
    contactsWithLidField,
    insertMessage,
    setMediaPath,
    messagesWithReactionField,
    upsertReaction,
    removeReaction,
    listChats,
    oldestMessage,
    countMessages,
    pendingMedia,
  }
}
