import { useState } from 'react'

/**
 * Copy something, and say that it happened.
 *
 * A clipboard is invisible: a button that copies and looks the same afterwards reads as a
 * button that does nothing. So it answers, either way.
 */
export function CopyButton({ text, children = 'Copy', ...rest }: { text: string } & React.ComponentProps<'button'>) {
  const [said, setSaid] = useState('')
  return (
    <button
      type="button"
      {...rest}
      onClick={async () => {
        setSaid((await copy(text)) ? 'Copied' : 'Could not copy')
        // Long enough to read, short enough that the button is a button again by the
        // time anybody wants it twice.
        setTimeout(() => setSaid(''), 1500)
      }}
    >
      <span aria-live="polite">{said || children}</span>
    </button>
  )
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    /*
     * Browsers hide the clipboard from a plain http:// address that is not this computer,
     * which is how Arlo is opened from anywhere else on an office network. The old way still
     * works there. Beside the button rather than on the body, because an open dialog takes the
     * focus back from anything outside it.
     */
    const box = document.createElement('textarea')
    box.value = text
    box.style.position = 'fixed'
    box.style.opacity = '0'
    ;(document.activeElement?.parentElement ?? document.body).append(box)
    box.select()
    const done = document.execCommand('copy')
    box.remove()
    return done
  }
}
