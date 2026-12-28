import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { appDir, test } from './app'

test('the licenses screen has the license, the notices and the way to the license files', async ({ launch }) => {
  const { page, catchOpened } = await launch()
  const opened = await catchOpened()
  await page.getByRole('button', { name: 'Licenses' }).click()
  await expect(page.getByRole('region', { name: 'Winnow' })).toContainText('Copyright (c) 2026 segun.io')
  const notices = page.getByRole('region', { name: 'Software by others' })
  await expect(notices).toContainText('FFMPEG (GNU General Public License, version 3 or later)')
  await expect(notices).toContainText('https://github.com/Segun-io/winnow/releases')

  await page.getByRole('button', { name: 'Open the license files' }).click()
  await expect.poll(opened).toEqual([join(appDir, 'licenses')])
  expect(existsSync(join(appDir, 'licenses/GPL-3.0.txt'))).toBe(true)

  await page.getByRole('button', { name: 'Back' }).click()
  await expect(page.getByRole('button', { name: 'New project…' })).toBeVisible()
})
