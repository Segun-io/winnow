import { app, WebContentsView } from 'electron'

// Loaded into the app before its own code, on macOS. There, the real pointer over the window would come between what a
// test does with the mouse, and end its drags. An empty view on top of the page takes all that macOS tells the window
// about the pointer. The tests' own input goes to the page without passing through the window, so the view can't stop it.
app.on('browser-window-created', (_, window) => {
  // Clicks and scrolling go to what is behind the window.
  window.setIgnoreMouseEvents(true)
  window.once('show', () => {
    const cover = new WebContentsView()
    cover.setBounds({ x: 0, y: 0, width: 10_000, height: 10_000 })
    window.contentView.addChildView(cover)
  })
  // The first time that the view takes something, the page is told that the pointer left it. Tests can't send that.
  window.webContents.on('before-mouse-event', (event, { type }) => {
    if (type === 'mouseLeave') event.preventDefault()
  })
})
