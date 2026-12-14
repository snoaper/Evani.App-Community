export interface ModelConnectionInput {
  name: string
  baseUrl: string
  model: string
  apiKey?: string // user UI only; never exposed through agent tools or returned
  images?: boolean
  contextTokens?: number
  useForNewProjects?: boolean
}
export interface ModelConnectionResult {
  ok: boolean
  message: string
  providerId?: string
  checks?: ModelConnectionCheck[]
  capabilities?: { text: boolean; tools: boolean; images: boolean; contextVerified: boolean }
}
export interface ModelConnectionCheck {
  id: 'connection' | 'discovery' | 'text' | 'tool-call' | 'tool-result' | 'images' | 'context'
  label: string
  state: 'passed' | 'failed' | 'unable' | 'not-tested'
  detail: string
}
