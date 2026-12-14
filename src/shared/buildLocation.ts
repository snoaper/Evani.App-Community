// The destination is owned by the desktop. A renderer may ask to open the
// native picker or restore the automatic location, never supply a path.
export type BuildLocationAction = 'status' | 'choose' | 'reset'
export interface BuildLocationView {
  selected: string | null
  available: boolean
  note?: string
}
