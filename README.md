# whatsapp-archiver

Archive un compte WhatsApp (conversations, messages, réactions, médias) dans une base SQLite locale, via [Baileys](https://github.com/WhiskeySockets/Baileys) (l'équivalent JS de whatsmeow).

## Installation

```bash
npm install
```

`better-sqlite3` compile un module natif : assurez-vous d'avoir Python, make et g++ (ou build-essential) installés.

## Utilisation

```bash
npm start
```

1. Au premier lancement, le script demande votre numéro de téléphone (format international, ex: `33612345678`) puis affiche un **code de pairing** à saisir dans WhatsApp : `Paramètres > Appareils liés > Lier un appareil > Lier avec un numéro de téléphone`.
2. Une fois connecté, le script écoute la synchronisation initiale de WhatsApp et enregistre toutes les conversations trouvées (avec les messages déjà transmis par cette synchro) dans `whatsapp.db`.
3. La liste des conversations est affichée ; vous choisissez celles à archiver **en détail** (numéros séparés par virgule, `all`, ou vide).
4. Le script demande ensuite si vous voulez aussi **télécharger les médias** (images, vidéos, audios, documents, stickers) de ces conversations — **désactivé par défaut** (répondre `o`/`oui` pour l'activer), car cela peut être volumineux et long.
5. Pour chaque conversation choisie, le script :
   - remonte l'historique complet par pagination (`fetchMessageHistory`),
   - si demandé, télécharge les médias dans `media/<chat>/`,
   - stocke tout dans la base.

Les sessions suivantes réutilisent les identifiants stockés dans `auth/` (pas besoin de re-scanner à chaque fois).

## Base de données

- `chats(id, name, is_group, unread_count, last_message_ts, synced_detail, raw_json)`
- `contacts(jid, name, raw_json)`
- `lid_mappings(lid, pn)` : WhatsApp identifie de plus en plus les participants de groupe par un `@lid` (id de confidentialité) plutôt que par leur numéro ; cette table relie les deux quand l'info est connue.
- `messages(id, chat_id, sender_jid, sender_name, from_me, timestamp, type, text, quoted_id, media_type, media_mimetype, media_path, raw_json)`
- `reactions(message_id, chat_id, author_jid, emoji, timestamp, raw_json)`

### Retrouver les noms

`sender_jid` (messages) et `author_jid` (reactions) sont des identifiants WhatsApp bruts (numéro `@s.whatsapp.net`, groupe `@g.us`, ou `@lid`), pas des noms. Deux vues SQL font la résolution automatiquement :

```sql
SELECT * FROM messages_readable WHERE chat_id = '...';   -- ajoute sender_display_name
SELECT * FROM reactions_readable WHERE chat_id = '...';  -- ajoute author_display_name
```

Elles utilisent la table `contacts` (et `lid_mappings` pour relier un `@lid` à son numéro) pour retrouver un nom, en ignorant le suffixe d'appareil (`:12`) que WhatsApp ajoute parfois. Le compte propriétaire de l'archive est ajouté automatiquement à `contacts` (son nom n'est jamais fourni par WhatsApp comme "contact" de lui-même).

⚠️ Une partie des `@lid` peut rester non résolue : WhatsApp ne fournit un nom que pour les personnes présentes dans vos contacts téléphone ; pour les autres (membres de groupe non enregistrés), même l'application WhatsApp n'affiche que leur identifiant/numéro — ce n'est pas une limite du script.

Chaque ligne conserve aussi le message brut (`raw_json`) pour ne rien perdre des champs non explicitement extraits (localisation, contact vCard, sondage, etc.).

Les réactions sont stockées séparément avec leur auteur (`author_jid`) et pointent vers le message ciblé (`message_id` + `chat_id`) ; une réaction vide (emoji retiré) supprime la ligne correspondante. Deux sources sont couvertes :
- les réactions déjà existantes sur un message, restituées via le champ `reactions` du message historique lui-même lors de la synchronisation,
- les réactions ajoutées/retirées en direct pendant que le script est connecté, reçues via l'événement `messages.reaction`.

## Notes

- Baileys est une librairie non officielle (reverse engineering du protocole WhatsApp Web multi-device). Un usage automatisé reste à vos risques : préférez un usage personnel/archivage raisonnable de votre propre compte.
- Les noms d'événements/API de Baileys évoluent entre versions ; si `fetchMessageHistory` ou la pagination se comportent différemment, vérifiez la version installée (`npm ls @whiskeysockets/baileys`) face à la doc du projet.
