import { execFileSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { copyrightsIn, copyrightsOf, licensesOfSources, readMembers } from './licenses.ts'

// Making the notices needs GNU tar.
describe.runIf(process.platform === 'linux')('the license files of an archive', () => {
  let dir: string
  let sources: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'winnow-licenses-test-'))
    sources = join(dir, 'sources')
    mkdirSync(sources)
    mkdirSync(join(dir, 'a-1/lib'), { recursive: true })
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const pack = (...options: string[]) => {
    const archive = join(sources, 'a-1.tar.gz')
    execFileSync('tar', ['-czf', archive, '-C', dir, ...options, 'a-1'])
    return archive
  }

  test('never have what a link leads to', async () => {
    writeFileSync(join(dir, 'private.txt'), 'something private')
    mkdirSync(join(dir, 'home'))
    writeFileSync(join(dir, 'home/LICENSE'), 'something private too')
    symlinkSync(join(dir, 'private.txt'), join(dir, 'a-1/LICENSE'))
    symlinkSync('../../../../../../../../../../../..' + join(dir, 'private.txt'), join(dir, 'a-1/COPYING'))
    symlinkSync(join(dir, 'home'), join(dir, 'a-1/linked'))
    writeFileSync(join(dir, 'a-1/lib/LICENSE'), 'The license of a.')
    const archive = pack()

    const texts = await licensesOfSources(sources)
    expect(texts).toContain('The license of a.')
    expect(texts).not.toContain('private')
    const members = ['a-1/LICENSE', 'a-1/COPYING', 'a-1/lib/LICENSE']
    expect([...(await readMembers(archive, members)).keys()]).toEqual(['a-1/lib/LICENSE'])
  })

  test('are reported as missing if there are only links', async () => {
    symlinkSync('/etc/hostname', join(dir, 'a-1/LICENSE'))
    pack()
    expect(await licensesOfSources(sources)).toContain('These have no license file, only what their source code says:\n  a-1.tar.gz')
  })

  test('are an error if their names lead out of the archive', async () => {
    writeFileSync(join(dir, 'a-1/LICENSE'), 'The license of a.')
    pack('--absolute-names', '--transform=s,^a-1/LICENSE,../LICENSE,')
    await expect(licensesOfSources(sources)).rejects.toThrow('has a file outside of it: ../LICENSE')
  })

  test('can have names that look like options of tar', async () => {
    mkdirSync(join(dir, 'a-1/--to-command=touch hacked'))
    writeFileSync(join(dir, 'a-1/--to-command=touch hacked/LICENSE'), 'An odd one.')
    const archive = pack('--transform=s,^a-1/--,--,')
    const member = '--to-command=touch hacked/LICENSE'
    expect((await readMembers(archive, [member])).get(member)?.toString()).toBe('An odd one.')
  })

  test('go with the copyright notices of the source files', async () => {
    writeFileSync(join(dir, 'a-1/lib/a.c'), '/* a\n * Copyright (C) 2001 Someone <someone@example.com>\n */\n')
    writeFileSync(join(dir, 'a-1/lib/b.c'), '// Copyright (C) 2002 Someone Else\n// GNU Lesser General Public License\n')
    linkSync(join(dir, 'a-1/lib/b.c'), join(dir, 'a-1/lib/c.c'))
    writeFileSync(join(dir, 'a-1/other.c'), '/* Copyright (C) 2003 Nobody */\n')
    const archive = pack()
    const [first, second] = ['Copyright (C) 2001 Someone <someone@example.com>', 'Copyright (C) 2002 Someone Else']
    expect(await copyrightsOf(archive, 'lib/')).toEqual([first, second])
    expect(await copyrightsOf(archive, 'lib/', /Lesser General Public/)).toEqual([second])
    expect(await copyrightsOf(archive, 'li')).toEqual([first, second])
    await expect(copyrightsOf(archive, 'gone/')).rejects.toThrow()
  })
})

test('copyright notices are found in comments of all kinds', () => {
  const text = ` * Copyright (c) 2013-2014 struktur AG, Dirk Farin <farin@struktur.de>
/* Copyright: 1990, N. Dessipris. */
 *           (C) 2001 Dirk Mueller (mueller@kde.org)
# © 2009-2014 by Kornel Lesiński.
 * The above copyright notice and this permission notice
 * copyright holders be liable for anything in 2001
`
  expect(copyrightsIn(text)).toEqual([
    'Copyright (c) 2013-2014 struktur AG, Dirk Farin <farin@struktur.de>',
    'Copyright: 1990, N. Dessipris.',
    '(C) 2001 Dirk Mueller (mueller@kde.org)',
    '© 2009-2014 by Kornel Lesiński.',
  ])
})
