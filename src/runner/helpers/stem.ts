import { createHash } from 'node:crypto'

/**
 * The file-name part for one page: readable, safe in any folder, and unique to the exact path.
 *
 * Only letters and digits survive, so a path can never climb out of the results folder. That alone
 * makes different pages collide - `/blog/post` and `/blog-post` both read `blog-post`, and on Windows
 * `/About` and `/about` are one file - and the second page's results would silently replace the
 * first's. A short hash of the exact path keeps them apart. The readable part is capped so a very long
 * path cannot push the whole file name past what Windows allows.
 */
export function stemOf(pathname: string): string {
  const readable = pathname.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 80).replace(/-$/, '') || 'root'
  const hash = createHash('sha1').update(pathname).digest('hex').slice(0, 6)
  return `${readable}-${hash}`
}
