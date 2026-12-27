import { useVirtualizer } from '@tanstack/react-virtual'
import { type KeyboardEvent, memo, type MouseEvent, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { mediaUrl, type ReviewItem } from '../../shared/api'

/** By hash. */
export interface Selection {
  /**
   * With the `members` that each had when it was selected. If a scan changes those, it is no longer what the user
   * selected, so it no longer is.
   */
  members: ReadonlyMap<string, string>
  /** The item that the keys go on from. */
  cursor: string | null
  /** Where a range starts. */
  anchor: string | null
}

export function selectionOf(items: ReviewItem[], cursor: string | null = null, anchor = cursor): Selection {
  return { members: new Map(items.map(({ hash, members }) => [hash, members])), cursor, anchor }
}

export function isSelected({ hash, members }: ReviewItem, selection: Selection): boolean {
  return selection.members.get(hash) === members
}

/** In pixels, like all sizes here. Thumbnails have 320, enough for a sharp picture on most screens. */
const SMALLEST_TILE = 150
const GAP = 8
/** A row that was scrolled past sooner asks for no thumbnails. */
const LOAD_AFTER_MS = 80
const REPORT_AFTER_MS = 100

interface Props {
  /** At least one. */
  items: ReviewItem[]
  selection: Selection
  onSelect: (selection: Selection) => void
  onOpen: (item: ReviewItem) => void
}

export function PhotoGrid({ items, selection, onSelect, onOpen }: Props) {
  const scroller = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const element = scroller.current!
    const measure = () => setWidth(element.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const columns = Math.max(1, Math.floor((width - GAP) / (SMALLEST_TILE + GAP)))
  const rowHeight = Math.max(SMALLEST_TILE, Math.floor((width - GAP) / columns))
  // eslint-disable-next-line react-hooks/incompatible-library -- Only matters to the React compiler, which isn't used.
  const virtualizer = useVirtualizer({
    count: width === 0 ? 0 : Math.ceil(items.length / columns),
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    overscan: 2,
    paddingStart: GAP,
  })
  useLayoutEffect(() => virtualizer.measure(), [virtualizer, rowHeight])

  const { startIndex, endIndex } = virtualizer.range ?? { startIndex: 0, endIndex: -1 }
  useEffect(() => {
    const visible = items.slice(startIndex * columns, (endIndex + 1) * columns).map(({ hash }) => hash)
    // Only makes thumbnails appear sooner, so there is nothing to tell the user if it fails.
    const timer = setTimeout(() => void window.winnow.setVisibleItems(visible).catch(console.error), REPORT_AFTER_MS)
    return () => clearTimeout(timer)
  }, [items, columns, startIndex, endIndex])

  const indexOf = (hash: string | null) => (hash === null ? -1 : items.findIndex((item) => item.hash === hash))

  /** From the anchor to this one. */
  const selectRange = (index: number, others: ReviewItem[] = []) => {
    const known = indexOf(selection.anchor)
    // If the anchor is gone, a range from the start would have much that the user didn't mean.
    const anchor = known >= 0 ? known : selection.anchor === null ? 0 : index
    const range = items.slice(Math.min(anchor, index), Math.max(anchor, index) + 1)
    onSelect(selectionOf([...others, ...range], items[index]!.hash, items[anchor]!.hash))
  }

  const select = (item: ReviewItem, event: MouseEvent) => {
    const { hash } = item
    const selected = () => items.filter((item) => isSelected(item, selection))
    const isToggle = event.metaKey || event.ctrlKey
    if (event.shiftKey) {
      selectRange(indexOf(hash), isToggle ? selected() : [])
    } else if (isToggle) {
      const others = selected().filter((other) => other.hash !== hash)
      onSelect(selectionOf(isSelected(item, selection) ? others : [...others, item], hash))
    } else {
      onSelect(selectionOf([item], hash))
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const cursor = indexOf(selection.cursor)
    if (event.key === ' ') {
      event.preventDefault()
      if (cursor >= 0 && !event.repeat) onOpen(items[cursor]!)
      return
    }
    const page = columns * Math.max(1, Math.floor((scroller.current!.clientHeight - GAP) / rowHeight))
    const targets: Record<string, number> = {
      ArrowLeft: cursor - 1,
      ArrowRight: cursor + 1,
      ArrowUp: cursor - columns,
      ArrowDown: cursor + columns,
      PageUp: cursor - page,
      PageDown: cursor + page,
      Home: 0,
      End: items.length - 1,
    }
    const target = targets[event.key]
    if (target === undefined) return
    event.preventDefault()
    const index = cursor < 0 && event.key !== 'End' ? 0 : Math.min(items.length - 1, Math.max(0, target))
    const item = items[index]!
    if (event.shiftKey) selectRange(index)
    else onSelect(selectionOf([item], item.hash))
    virtualizer.scrollToIndex(Math.floor(index / columns))
  }

  return (
    <div
      className="grid"
      ref={scroller}
      role="listbox"
      aria-label="Photos and videos"
      aria-multiselectable="true"
      aria-activedescendant={selection.cursor === null ? undefined : idOf(selection.cursor)}
      tabIndex={0}
      onKeyDown={onKeyDown}
    >
      <div role="presentation" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map(({ index, start }) => (
          <TileRow key={index} top={start} height={rowHeight} columns={columns}>
            {(isLoading) =>
              items.slice(index * columns, (index + 1) * columns).map((item, column) => (
                <Tile
                  key={item.hash}
                  item={item}
                  position={index * columns + column + 1}
                  total={items.length}
                  isSelected={isSelected(item, selection)}
                  isCursor={selection.cursor === item.hash}
                  isLoading={isLoading}
                  onClick={select}
                  onOpen={onOpen}
                />
              ))
            }
          </TileRow>
        ))}
      </div>
    </div>
  )
}

interface TileRowProps {
  top: number
  height: number
  columns: number
  children: (isLoading: boolean) => React.ReactNode
}

function TileRow({ top, height, columns, children }: TileRowProps) {
  const [isLoading, setIsLoading] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setIsLoading(true), LOAD_AFTER_MS)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div
      role="presentation"
      className="tiles"
      style={{ transform: `translateY(${top}px)`, height, gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
    >
      {children(isLoading)}
    </div>
  )
}

interface TileProps {
  item: ReviewItem
  position: number
  total: number
  isSelected: boolean
  isCursor: boolean
  isLoading: boolean
  onClick: (item: ReviewItem, event: MouseEvent) => void
  onOpen: (item: ReviewItem) => void
}

const Tile = memo(function Tile({ item, position, total, isSelected, isCursor, isLoading, onClick, onOpen }: TileProps) {
  const { hash, name, type, decision, groupSize } = item
  const label = [name, type === 'video' && 'video', groupSize > 1 && `group of ${groupSize}`, decision]
  return (
    <div
      id={idOf(hash)}
      role="option"
      aria-label={label.filter(Boolean).join(', ')}
      aria-selected={isSelected}
      aria-posinset={position}
      aria-setsize={total}
      title={name}
      className={isCursor ? 'tile cursor' : 'tile'}
      data-decision={decision}
      onClick={(event) => onClick(item, event)}
      onDoubleClick={() => onOpen(item)}
    >
      {isLoading && <img src={mediaUrl('thumb', hash)} alt="" draggable={false} />}
      {decision !== 'unreviewed' && (
        <span className="mark">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d={decision === 'staged' ? 'M3.5 8.5l3 3 6-7' : 'M4 4l8 8M12 4l-8 8'} />
          </svg>
        </span>
      )}
      <span className="kinds">
        {groupSize > 1 && (
          <span>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.5 5.5h8v8h-8zM5.5 5.5v-3h8v8h-3" />
            </svg>
            {groupSize}
          </span>
        )}
        {type === 'video' && (
          <span>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M5 3.5l7 4.5-7 4.5z" fill="currentcolor" />
            </svg>
          </span>
        )}
      </span>
    </div>
  )
})

function idOf(hash: string): string {
  return `item-${hash}`
}
