const icons = {
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  close: '<path d="m5 5 14 14M5 19 19 5"/>',
  prev: '<path d="m15 6-6 6 6 6"/>',
  next: '<path d="m9 6 6 6-6 6"/>',
  play: '<path fill="currentColor" d="M6 4a1 1 0 0 1 1.5-.85l13 8a1 1 0 0 1 0 1.7l-13 8A1 1 0 0 1 6 20z"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  focus: '<rect x="2" y="4" width="12" height="16" rx="1"/><path d="M17 4h5v16h-5m0-8h5"/>',
  mixed: '<rect x="2" y="4" width="20" height="16" rx="1"/><path d="M12 4v16M5 9h4m-4 4h4m3-1h10"/>',
  screen: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8m-4-4v4"/>',
  camera: '<rect x="2" y="5" width="14" height="14" rx="2"/><path d="m16 10 6-4v12l-6-4"/>',
  layers: '<path d="m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5"/>',
  github: '<path fill="currentColor" stroke="none" d="M12 .7a11.6 11.6 0 0 0-3.67 22.61c.58.11.79-.25.79-.56v-2.16c-3.23.7-3.91-1.37-3.91-1.37-.52-1.35-1.28-1.7-1.28-1.7-1.06-.72.08-.71.08-.71 1.17.08 1.78 1.2 1.78 1.2 1.04 1.77 2.73 1.26 3.4.97.1-.75.4-1.26.74-1.55-2.58-.29-5.29-1.29-5.29-5.74 0-1.27.45-2.31 1.2-3.12-.12-.3-.52-1.48.11-3.08 0 0 .98-.31 3.2 1.19a11 11 0 0 1 5.82 0c2.22-1.5 3.2-1.19 3.2-1.19.64 1.6.24 2.78.12 3.08.74.81 1.19 1.85 1.19 3.12 0 4.46-2.72 5.44-5.3 5.73.42.36.79 1.07.79 2.16v3.18c0 .31.21.68.8.56A11.6 11.6 0 0 0 12 .7Z"/>'
}
function icon(name) {
  return `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`
}

const brand = '<a class="brand" href="index.html"><img src="assets/betterframe-logo-dark.png" alt="BetterFrame" width="480" height="118"></a>'
const github = `<a class="github" href="https://github.com/BetterCorp/BetterFrame">${icon('github')}GitHub</a>`
const pages = {index:'Overview', features:'Features', uses:'Use cases', demo:'Demo', start:'Get started'}
const links = Object.entries(pages).map(([key, title]) => {
  const active = document.body.classList.contains(({index:'home',demo:'demo-page'})[key] || key)
  return `<a href="${key}.html" ${active ? 'aria-current="page"' : ''}>${title}</a>`
})
document.querySelector('header').innerHTML = `
  <div class="wrap topbar">
    ${brand}
    <nav id="navigation" aria-label="Main">${links.join('')}${github}</nav>
    <div class="top-actions">${github}<a class="btn primary" href="start.html">Get started</a>
      <button class="menu" aria-label="Toggle navigation" aria-controls="navigation" aria-expanded="false">${icon('menu')}</button>
    </div>
  </div>`
document.querySelector('footer').innerHTML = `
  <div class="wrap footer-inner">${brand}<nav aria-label="Footer">${links.join('')}${github}</nav></div>
  <div class="wrap footer-meta">
    <span>Copyright © 2024–2026 BetterCorp.</span>
    <div>
      <a href="https://github.com/BetterCorp/BetterFrame/releases">Release notes</a>
      <a href="notices.html">Licensing &amp; credits</a>
    </div>
    <span>Built by <a href="https://bettercorp.dev">BetterCorp</a></span>
  </div>`
document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon) })

const menu = document.querySelector('.menu')
function toggleMenu(open) {
  menu.setAttribute('aria-expanded', String(open))
  menu.innerHTML = icon(open ? 'close' : 'menu')
  document.querySelector('header').classList.toggle('open',open)
}
menu.onclick = () => {
  const opening = menu.getAttribute('aria-expanded') !== 'true'
  toggleMenu(opening)
  if (opening) document.querySelector('#navigation a').focus()
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
    event.preventDefault()
    toggleMenu(false)
    menu.focus()
  }
})
document.addEventListener('click', event => {
  if (menu.getAttribute('aria-expanded') === 'true' && !event.composedPath().includes(document.querySelector('header'))) toggleMenu(false)
})

const feeds = [
  ['terminal','Port Terminal'], ['warehouse','Warehouse'],
  ['gate','Main Gate'], ['yard','Container Yard']
]
const strip = document.querySelector('.thumbnails')
if (strip) {
  const scenes = document.querySelectorAll('.scenes img')
  let current = 0
  strip.innerHTML = feeds.map(([image, name], i) => `
    <button class="thumb" aria-label="Show ${name}">
      <img src="assets/${image}-sm.webp" alt="">
      <span class="code">CAM 0${i + 1}</span><strong>${name}</strong>
    </button>`).join('')
  const thumbs = strip.querySelectorAll('.thumb')
  function show(index) {
    current = (index + feeds.length) % feeds.length
    thumbs.forEach((thumb, i) => {
      thumb.setAttribute('aria-pressed', String(i === current))
      scenes[i].classList.toggle('current', i === current)
    })
    document.querySelector('.pitch .ghost').href = 'demo.html?layout=focus&camera=' + current
  }
  thumbs.forEach((button, i) => { button.onclick = () => show(i) })
  document.querySelectorAll('[data-move]').forEach(button => {
    button.onclick = () => show(current + Number(button.dataset.move))
  })
  strip.onkeydown = event => {
    if (!['ArrowLeft','ArrowRight'].includes(event.key)) return
    show(current + (event.key === 'ArrowLeft' ? -1 : 1))
    thumbs[current].focus()
  }
  show(0)
}

const dispatch = `<div class="dispatch">
  <b>Dispatch board</b><span>Bay assignments</span>
  <div>Bay 01 <em>Loading</em></div><div>Bay 02 <em>Ready</em></div>
  <div>Bay 03 <em>In transit</em></div><div>Bay 04 <em>Ready</em></div>
</div>`
function renderWall(container, layout, camera, interactive) {
  container.dataset.wall = layout
  const order = [camera, ...feeds.map((_,i) => i).filter(i => i !== camera)]
  const ids = {grid:[0,1,2,3], focus:order, mixed:[1,3], single:[camera]}[layout]
  const tag = interactive ? 'button' : 'div'
  container.innerHTML = (layout === 'mixed' ? dispatch : '') + ids.map(i => {
    const [image, name] = feeds[i]
    const action = layout === 'single' ? 'Return to layout' : (layout === 'focus' && camera !== i ? 'Focus on ' : 'Enlarge ') + name
    return `<${tag} class="feed" data-feed="${i}" ${interactive ? 'aria-label="'+action+'"' : ''}>
      <img src="assets/${image}.webp" alt="">
      <span><small>CAM 0${i+1} / </small>${name}</span>
      ${layout === 'single' ? '<b>Return to layout</b>' : ''}
    </${tag}>`
  }).join('')
}
document.querySelectorAll('.preview').forEach(el => renderWall(el, el.dataset.wall, 2, false))

const wall = document.querySelector('.wall')
if (wall) {
  const params = new URLSearchParams(location.search)
  const buttons = document.querySelectorAll('[data-layout]')
  let layout = ['focus','mixed'].includes(params.get('layout')) ? params.get('layout') : 'grid'
  let camera = /^[0-3]$/.test(params.get('camera')) ? Number(params.get('camera')) : 2
  let enlarged = null
  const hints = {
    grid:'Select any camera to enlarge it.',
    focus:'Select a side camera to bring it into focus, or enlarge the main view.',
    mixed:'Select a camera beside the dispatch board to enlarge it.',
    single:'Select the camera again or press Escape to return.'
  }
  function update(focusId) {
    const mode = enlarged === null ? layout : 'single'
    renderWall(wall, mode, enlarged ?? camera, true)
    buttons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.layout === layout && enlarged === null)))
    document.querySelector('.hint').textContent = hints[mode]
    if (focusId !== undefined) wall.querySelector('[data-feed="'+focusId+'"]').focus({preventScroll:true})
  }
  function restore() {
    const previous = enlarged
    enlarged = null
    update(previous)
  }
  buttons.forEach(button => {
    button.onclick = () => {
      layout = button.dataset.layout
      enlarged = null
      update()
    }
  })
  wall.onclick = event => {
    const feed = event.target.closest('button')
    if (!feed) return
    if (enlarged !== null) return restore()
    const id = Number(feed.dataset.feed)
    if (layout === 'focus' && camera !== id) camera = id
    else enlarged = id
    update(id)
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && enlarged !== null && !event.defaultPrevented) restore()
  })
  update()
}
