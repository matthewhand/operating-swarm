import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import type { Plugin } from 'vite'

/** Hash every emitted file including lazy chunks, excluding only the receipt itself. */
export function stampDist(revision: string): Plugin {
    return {
        name: 'oswarm-release-identity',
        apply: 'build',
        transformIndexHtml() {
            return [{ tag: 'meta', attrs: { name: 'oswarm-dist', content: 'pending' }, injectTo: 'head' }]
        },
        writeBundle(options) {
            if (!options.dir) return
            const root = options.dir
            const files = readdirSync(root, { recursive: true, withFileTypes: true })
                .filter(entry => entry.isFile())
                .map(entry => resolve(entry.parentPath, entry.name).slice(resolve(root).length + 1).split(sep).join('/'))
                .filter(path => path !== 'oswarm-build.json')
                .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
            const hash = createHash('sha256')
            const index = resolve(root, 'index.html')
            if (!files.includes('index.html')) return
            for (const file of files) {
                const sha = createHash('sha256').update(readFileSync(resolve(root, file))).digest('hex')
                hash.update(file).update('\0').update(sha).update('\0')
            }
            // The page identifies the pre-stamp tree to avoid hashing itself.
            const payload = hash.digest('hex')
            const html = readFileSync(index, 'utf8')
            const tag = 'name="oswarm-dist" content="pending"'
            if (!html.includes(tag)) throw new Error('Missing build stamp placeholder')
            writeFileSync(index, html.replace(tag, tag.replace('pending', payload)))
            const receipt = { revision, payload, files: files.length,
                index: createHash('sha256').update(readFileSync(index)).digest('hex') }
            writeFileSync(resolve(root, 'oswarm-build.json'), JSON.stringify(receipt) + '\n')
        },
    }
}
