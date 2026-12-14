import { PHONE_CHUNK, PHONE_MAX_PAYLOAD, type PhoneFile } from '../../../shared/remoteComposer'
import type { ImageAttachment, SendMode } from '../../../shared/types'
import nacl from 'tweetnacl'
import { randomId, toB64 } from '../../../shared/remoteProtocol'

type Call = (method: string, args: unknown[]) => Promise<unknown>
// A rejected/disconnected submission keeps its request ID. Editing the payload creates a new request.
// Only a digest is retained here; image/file bytes stay in the user's composer.
export function phoneSubmitter(call: Call) {
  const requests = new Map<string, string>()
  return async (project: string, text: string, images: ImageAttachment[], mode: SendMode, files: PhoneFile[] = [], direct = false) => {
    const payload = JSON.stringify({ images, files })
    if (payload.length > PHONE_MAX_PAYLOAD) throw Error('Attachments total more than 40 MB. Remove a file and retry.')
    const source = JSON.stringify([project, text, mode, payload, direct])
    const hash = toB64(nacl.hash(new TextEncoder().encode(source)))
    let id = requests.get(hash)
    if (!id) { id = randomId(24); requests.set(hash, id) }
    for (let offset = 0, index = 0; offset < payload.length; offset += PHONE_CHUNK, index++) await call('composer.chunk', [project, id, index, payload.slice(offset, offset + PHONE_CHUNK)])
    const result = await call('composer.submit', [project, id, text, mode, direct])
    requests.delete(hash)
    return result
  }
}
