import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react'
import type { Folder, Library, Place } from '../../shared/api'

interface Node {
  key: string
  name: string
  items: number
  /** Null for the one that only has the albums in it. */
  place: Place | null
  nodes: Node[]
}

interface Row {
  node: Node
  level: number
  parent: Node | null
  isOpen: boolean
}

interface Props {
  library: Library
  place: Place
  onChange: (place: Place) => void
}

export function FolderTree({ library, place, onChange }: Props) {
  /** What the user opened or closed, by key. */
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map())
  /** Null for the row of the place that is shown. */
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const tree = useRef<HTMLUListElement>(null)
  const nodes = useMemo(() => nodesOf(library), [library])
  const rows = useMemo(() => openRows(nodes, toggled), [nodes, toggled])

  const shownKey = keyOf(place)
  const focused =
    rows.find(({ node }) => node.key === focusedKey) ?? rows.find(({ node }) => node.key === shownKey) ?? rows[0]!

  // Only for the keys: on a click, the browser has moved the focus already.
  const mustFocus = useRef(false)
  useEffect(() => {
    if (!mustFocus.current) return
    mustFocus.current = false
    tree.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus()
  })
  const focus = (row: Row | undefined) => {
    if (!row) return
    mustFocus.current = true
    setFocusedKey(row.node.key)
  }

  const toggle = ({ node, isOpen }: Row) => setToggled((current) => new Map(current).set(node.key, !isOpen))
  const choose = (row: Row) => {
    setFocusedKey(row.node.key)
    if (row.node.place) onChange(row.node.place)
    else toggle(row)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const index = rows.indexOf(focused)
    const hasNodes = focused.node.nodes.length > 0
    if (event.key === 'ArrowDown') focus(rows[index + 1])
    else if (event.key === 'ArrowUp') focus(rows[index - 1])
    else if (event.key === 'Home') focus(rows[0])
    else if (event.key === 'End') focus(rows.at(-1))
    else if (event.key === 'ArrowRight' && hasNodes && !focused.isOpen) toggle(focused)
    else if (event.key === 'ArrowRight' && hasNodes) focus(rows[index + 1])
    else if (event.key === 'ArrowLeft' && hasNodes && focused.isOpen) toggle(focused)
    else if (event.key === 'ArrowLeft') focus(rows.find(({ node }) => node === focused.parent))
    else if (event.key === 'Enter' || event.key === ' ') choose(focused)
    else return
    event.preventDefault()
  }

  return (
    <nav aria-label="Folders">
      <ul role="tree" aria-label="Folders and albums" ref={tree} onKeyDown={onKeyDown}>
        {rows.map((row) => {
          const { node, level, isOpen } = row
          return (
            <li
              key={node.key}
              role="treeitem"
              aria-label={`${node.name}, ${node.items.toLocaleString()}`}
              aria-level={level}
              aria-selected={node.key === shownKey}
              aria-expanded={node.nodes.length > 0 ? isOpen : undefined}
              tabIndex={row === focused ? 0 : -1}
              title={node.name}
              style={{ paddingInlineStart: `${(level - 1) * 0.9 + 0.25}rem` }}
              onClick={() => choose(row)}
            >
              <span
                className="toggle"
                onClick={(event) => {
                  if (node.nodes.length === 0) return
                  event.stopPropagation()
                  toggle(row)
                }}
              >
                {node.nodes.length > 0 && (
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M6 4l4 4-4 4" />
                  </svg>
                )}
              </span>
              <span className="name">{node.name}</span>
              <span className="number">{node.items.toLocaleString()}</span>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

function keyOf(place: Place): string {
  switch (place.kind) {
    case 'all':
      return 'all'
    case 'folder':
      return `folder/${place.sourceId}/${place.path}`
    case 'album':
      return `album/${place.title}`
  }
}

function newNode(place: Place, name: string, items: number, nodes: Node[] = []): Node {
  return { key: keyOf(place), name, items, place, nodes }
}

function nodesOf({ items, sources, albums }: Library): Node[] {
  const albumNodes = albums.map(({ title, items }) => newNode({ kind: 'album', title }, title, items))
  return [
    newNode({ kind: 'all' }, 'All items', items),
    ...sources.map(({ id, label, root }) => folderNode(id, root, label)),
    ...(albums.length > 0 ? [{ key: 'albums', name: 'Albums', items: albums.length, place: null, nodes: albumNodes }] : []),
  ]
}

function folderNode(sourceId: number, { path, items, folders }: Folder, name: string): Node {
  const nodes = folders.map((folder) => folderNode(sourceId, folder, folder.path.slice(folder.path.lastIndexOf('/') + 1)))
  return newNode({ kind: 'folder', sourceId, path }, name, items, nodes)
}

/** Unless the user toggled them, the top level is open, and so is a folder with no other next to it, as in a Takeout. */
function openRows(nodes: Node[], toggled: ReadonlyMap<string, boolean>, parent: Row | null = null): Row[] {
  return nodes.flatMap((node) => {
    const isOpen = node.nodes.length > 0 && (toggled.get(node.key) ?? (!parent || nodes.length === 1))
    const row = { node, level: (parent?.level ?? 0) + 1, parent: parent?.node ?? null, isOpen }
    return isOpen ? [row, ...openRows(node.nodes, toggled, row)] : [row]
  })
}
