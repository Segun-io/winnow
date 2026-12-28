import { readFile, writeFile } from 'node:fs/promises'

/**
 * electron-builder's shortcuts name an icon that it only puts into the MSI if the app has one of its own, and WiX fails
 * without it. A shortcut that names none has the icon of Winnow.exe. Remove this when the app gets an icon.
 */
export default async function msiProjectCreated(file) {
  const project = await readFile(file, 'utf8')
  if (project.includes('<Icon ')) throw new Error('The app has an icon now, so scripts/msi-project.mjs can go.')
  await writeFile(file, project.replace(/(<Shortcut [^>]*) Icon="[^"]*"/g, '$1'))
}
