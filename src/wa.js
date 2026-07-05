import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, Browsers } from '@whiskeysockets/baileys'
import P from 'pino'

const logger = P({ level: 'silent' })

const MAX_ATTEMPTS = 6
// WhatsApp ferme volontairement la connexion juste après l'appairage (515) ou lors d'aléas réseau ;
// ces codes appellent une reconnexion, contrairement à `loggedOut` qui est définitif.
const RECOVERABLE_CODES = new Set([
  DisconnectReason.restartRequired,
  DisconnectReason.connectionClosed,
  DisconnectReason.connectionLost,
  DisconnectReason.timedOut,
])

export async function connectWhatsApp({ authDir, askPhoneNumber, onSocketCreated }) {
  const { state, saveCreds } = await useMultiFileAuthState(authDir)
  const { version } = await fetchLatestBaileysVersion()

  async function attempt(attemptNumber) {
    const sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
    })

    sock.ev.on('creds.update', saveCreds)
    onSocketCreated?.(sock)

    // attaché avant toute opération asynchrone pour ne rater aucun événement précoce
    const outcome = new Promise((resolve) => {
      sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update
        if (connection === 'open') {
          resolve({ status: 'open' })
        } else if (connection === 'close') {
          resolve({ status: 'close', statusCode: lastDisconnect?.error?.output?.statusCode })
        }
      })
    })

    if (!sock.authState.creds.registered) {
      const rawPhone = await askPhoneNumber()
      const phoneNumber = rawPhone.replace(/[^0-9]/g, '')
      const code = await sock.requestPairingCode(phoneNumber)
      console.log(`\nCode de pairing WhatsApp : ${code}\n(Entrez ce code dans WhatsApp > Appareils liés > Lier avec un numéro de téléphone)\n`)
    }

    const result = await outcome
    if (result.status === 'open') return sock

    if (result.statusCode === DisconnectReason.loggedOut) {
      throw new Error('Session déconnectée (logged out). Supprimez le dossier auth/ et relancez pour re-appairer.')
    }

    if (!RECOVERABLE_CODES.has(result.statusCode) || attemptNumber >= MAX_ATTEMPTS) {
      throw new Error(`Connexion fermée avant d'être établie (code ${result.statusCode ?? 'inconnu'}).`)
    }

    console.log(
      result.statusCode === DisconnectReason.restartRequired
        ? 'Redémarrage de la connexion (requis après l\'appairage)...'
        : `Reconnexion après une coupure (code ${result.statusCode})...`
    )
    return attempt(attemptNumber + 1)
  }

  return attempt(1)
}
