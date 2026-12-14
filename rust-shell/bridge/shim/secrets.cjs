// safeStorage (owner: the data/app worker, DECISIONS.md S8; the shell's side
// is secrets.rs, op "secret.key"), in Electron's own format so the secrets
// Evani.App stored stay readable and the Electron copy can read new ones:
//   Windows  "v10" + 12-byte nonce + AES-256-GCM ciphertext + 16-byte tag,
//            with the key from Local State (the shell unlocks it with DPAPI)
//   macOS    "v10" + AES-128-CBC (IV of 16 spaces), the key PBKDF2-SHA1 of
//            the Keychain's "<app name> Safe Storage" password
// The key comes once, before the app's code runs (ctx.prepares, run by
// sidecar-boot.cjs): safeStorage's calls are synchronous.

'use strict'
const crypto = require('node:crypto')

const PREFIX = Buffer.from('v10')

function install(ctx) {
  let key = null // { scheme: 'win-gcm' | 'mac-cbc', key: Buffer }
  ;(ctx.prepares ??= []).push(async () => {
    try {
      const k = await ctx.call('secret.key')
      if (k?.available && k.scheme === 'win-gcm') key = { scheme: k.scheme, key: Buffer.from(k.key, 'base64') }
      else if (k?.available && k.scheme === 'mac-cbc') key = { scheme: k.scheme, key: crypto.pbkdf2Sync(k.password, 'saltysalt', 1003, 16, 'sha1') }
      else if (k?.error) console.error(`[sidecar] safeStorage isn't available: ${k.error}`)
    } catch (e) {
      console.error(`[sidecar] safeStorage isn't available: ${e.message}`)
    }
  })

  function encrypt(plain) {
    const data = Buffer.from(plain, 'utf8')
    if (key.scheme === 'win-gcm') {
      const nonce = crypto.randomBytes(12)
      const c = crypto.createCipheriv('aes-256-gcm', key.key, nonce)
      const body = Buffer.concat([c.update(data), c.final()])
      return Buffer.concat([PREFIX, nonce, body, c.getAuthTag()])
    }
    const c = crypto.createCipheriv('aes-128-cbc', key.key, Buffer.alloc(16, ' '))
    return Buffer.concat([PREFIX, c.update(data), c.final()])
  }

  function decrypt(buf) {
    if (buf.length < PREFIX.length || !buf.subarray(0, 3).equals(PREFIX)) throw new Error('not v10')
    const body = buf.subarray(3)
    if (key.scheme === 'win-gcm') {
      if (body.length < 12 + 16) throw new Error('too short')
      const d = crypto.createDecipheriv('aes-256-gcm', key.key, body.subarray(0, 12))
      d.setAuthTag(body.subarray(body.length - 16))
      return Buffer.concat([d.update(body.subarray(12, body.length - 16)), d.final()]).toString('utf8')
    }
    const d = crypto.createDecipheriv('aes-128-cbc', key.key, Buffer.alloc(16, ' '))
    return Buffer.concat([d.update(body), d.final()]).toString('utf8')
  }

  // Electron's messages (shell/browser/api/electron_api_safe_storage.cc).
  const safeStorage = {
    isEncryptionAvailable: () => !!key,
    isAsyncEncryptionAvailable: async () => !!key,
    encryptString(plain) {
      if (!key) throw new Error('Error while encrypting the text provided to safeStorage.encryptString. Encryption is not available.')
      if (typeof plain !== 'string') throw new TypeError('Expected the first argument of encryptString() to be a string')
      return encrypt(plain)
    },
    decryptString(buf) {
      if (!key) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString. Decryption is not available.')
      if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) throw new TypeError('Expected the first argument of decryptString() to be a buffer')
      try {
        return decrypt(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength))
      } catch {
        throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
      }
    },
    getSelectedStorageBackend: () => 'unknown',
    setUsePlainTextEncryption: () => {}
  }
  return { electron: { safeStorage: ctx.partial('safeStorage', safeStorage) }, shell: {} }
}

module.exports = { install }
