// A picture from a project file that shows a small plain note ("Picture cleared to save space")
// when the file is gone (Disk clean-up removes old screenshots), instead of a broken image.
// Same className and size as the picture it stands in for, so the layout doesn't jump.
// What counts as "gone": src/shared/clearedPicture.ts. A data: or web picture is left alone.

import { useEffect, useState, type ImgHTMLAttributes } from 'react'
import { PICTURE_CLEARED_TEXT, showClearedPicture } from '../../../shared/clearedPicture'
import '../clearedPicture.css'

type Props = ImgHTMLAttributes<HTMLImageElement> & {
  missing?: boolean // already known to be gone (no need to try loading it)
  placeholderClassName?: string // class for the note, when it should look different from the picture's own
}

export default function ClearedPicture({ missing, placeholderClassName, onError, onLoad, ...img }: Props) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [img.src])
  if (showClearedPicture({ src: img.src, failed, missing })) {
    return (
      <span className={`cleared-picture ${placeholderClassName ?? img.className ?? ''}`.trim()} role="img" aria-label={PICTURE_CLEARED_TEXT} title={PICTURE_CLEARED_TEXT} data-test="picture-cleared">
        {PICTURE_CLEARED_TEXT}
      </span>
    )
  }
  return (
    <img
      {...img}
      alt={img.alt ?? ''}
      onError={(e) => {
        setFailed(true)
        onError?.(e)
      }}
      onLoad={(e) => {
        setFailed(false)
        onLoad?.(e)
      }}
    />
  )
}
