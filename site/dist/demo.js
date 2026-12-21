// Match quickLayoutCells in the admin service. A dashboard is web content.
// All sources are local, with an illustrative slideshow in place of a signage service.
const layouts = {
  mixed: {
    preset: '2×2',
    description: 'Watch the terminal alongside shift totals, the port website and a sample signage playlist.',
    tiles: [0, 'dashboard', 'web', 'signage']
  },
  focus: {
    preset: 'Big left + rail',
    description: 'Keep the gate in the main view. The side rail shows the terminal, warehouse, yard and a custom HTML weather panel.',
    tiles: [2, 0, 1, 3, 'html']
  },
  dispatch: {
    preset: 'Focus + right/bottom',
    description: 'Follow shift totals in the centre with four camera views, a local website, an HTML weather panel and sample signage around the edges.',
    tiles: ['dashboard', 0, 2, 1, 3, 'web', 'html', 'signage']
  },
  grid: {
    preset: '2×2',
    description: 'Compare the synthetic terminal recording with still views of the warehouse, main gate and container yard.',
    tiles: [0, 1, 2, 3]
  }
}

const display = document.querySelector('.display')
const motion = document.querySelector('#motion')
const layoutButtons = document.querySelectorAll('[data-layout]')
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
let paused = reducedMotion.matches
let timer
let elapsed = 0

function cameraCell(cell, id) {
  const [file, name] = feeds[id]
  const poster = 'assets/' + file + '.webp'
  const still = new Image()
  still.alt = name + ' simulation'
  still.src = poster
  const label = document.createElement('span')
  label.innerHTML = `<i>CAM 0${id + 1} / </i>${name}`
  const status = document.createElement('small')
  status.textContent = 'Still'
  cell.append(still, label, status)
  if (id !== 0) return

  const video = document.createElement('video')
  video.loop = video.muted = video.playsInline = true
  video.preload = 'none'
  video.setAttribute('aria-label', 'Simulated harbour recording')
  video.onplaying = () => {
    video.hidden = false
    status.textContent = 'Replay'
  }
  video.onpause = () => {
    if (!video.hidden) status.textContent = 'Paused'
  }
  video.addEventListener('error', () => {
    video.hidden = true
    status.textContent = 'Still'
  })
  video.hidden = true
  video.src = 'assets/harbour.webm'
  cell.append(video)
}

function websiteCell(cell) {
  // Keep the summary visible unless the real local document can be read.
  cell.innerHTML = '<div class="schedule"><b>North Quay · Arrivals</b><span>Bay Petrel · 18:30</span><span>Coral Wing · 19:15</span></div>'
  const frame = document.createElement('iframe')
  frame.title = 'Sample website showing the North Quay vessel schedule'
  frame.tabIndex = -1
  frame.sandbox = 'allow-same-origin'
  frame.onload = () => {
    if (frame.contentDocument?.querySelector('table tbody tr')) {
      frame.classList.add('loaded')
      cell.querySelector('.schedule').hidden = true
    }
  }
  frame.src = 'assets/port.html'
  cell.append(frame)
}

const slides = [
  ['yard', 'Safety briefing', 'Stay in the marked lanes.', 'Use the blue walkway to the gate.'],
  ['warehouse', 'Shift change', 'Meet at Bay 04.', 'Evening handover starts at 19:30.'],
  ['gate', 'Driver check-in', 'Have your pass ready.', 'Use Gate 02 for container pickups.']
]
function signageCell(cell) {
  const slide = Math.floor(elapsed / 7) % slides.length
  const [image, title, headline, line] = slides[slide]
  cell.innerHTML = `<img alt="" src="assets/${image}.webp">
    <div class="poster"><span>${title}</span><b>${headline}</b><small>${line}</small>
    <div class="sequence" aria-label="Sample slide ${slide + 1} of ${slides.length}">${slides.map((_, i) => i === slide ? '<i class="selected"></i>' : '<i></i>').join('')}</div></div>`
}

function updateBoard() {
  const board = display.querySelector('.metrics')
  if (!board) return
  const hourly = [24, 35, 44, 49, 51, 61, 58, 65, 29 + Math.min(35, Math.floor(elapsed / 5))]
  board.querySelector('[data-total]').textContent = hourly.reduce((sum, n) => sum + n)
  board.querySelector('g').innerHTML = hourly.map((n, i) =>
    `<rect x="${4 + 53 * i}" y="${77 - n}" width="43" height="${n}" rx="3"${i === 8 ? ' fill="#52e1c4"' : ''}/>`
  ).join('')
}

function syncPlayback() {
  clearInterval(timer)
  motion.textContent = paused ? 'Play motion' : 'Pause motion'
  const video = display.querySelector('video')
  if (paused || document.hidden) {
    video.pause()
    return
  }
  video.play().catch(() => {
    // With autoplay blocked, the original still and label remain in place.
    if (video.paused && video.currentTime === 0) video.hidden = true
  })
  timer = setInterval(() => {
    elapsed++
    if (elapsed % 5 === 0) updateBoard()
    const sign = display.querySelector('.signage')
    if (sign && elapsed % 7 === 0) signageCell(sign)
  }, 1000)
}

function showLayout(name) {
  const layout = layouts[name]
  display.querySelector('video')?.pause()
  display.replaceChildren()
  display.dataset.preset = name
  layoutButtons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.layout === name)))
  document.querySelector('#preset').textContent = layout.preset
  document.querySelector('#description').textContent = layout.description
  for (const tile of layout.tiles) {
    const cell = document.createElement('div')
    cell.className = typeof tile === 'number' ? 'camera' : tile
    display.append(cell)
    if (tile === 'web') websiteCell(cell)
    else if (tile === 'signage') signageCell(cell)
    else if (tile === 'dashboard') cell.append(document.querySelector('#board').content.cloneNode(true))
    else if (tile === 'html') cell.append(document.querySelector('#weather').content.cloneNode(true))
    else cameraCell(cell, tile)
  }
  updateBoard()
  syncPlayback()
}

for (const button of layoutButtons) {
  button.onclick = () => {
    if (button.dataset.layout === display.dataset.preset) return
    showLayout(button.dataset.layout)
    const url = new URL(location.href)
    url.searchParams.set('layout', button.dataset.layout)
    url.searchParams.delete('camera')
    if (location.protocol !== 'file:') history.replaceState(null, '', url)
  }
}
motion.onclick = () => {
  paused = !paused
  syncPlayback()
}
reducedMotion.addEventListener('change', event => {
  paused = event.matches
  syncPlayback()
})
document.addEventListener('visibilitychange', syncPlayback)
const requested = new URLSearchParams(location.search).get('layout')
showLayout(Object.hasOwn(layouts, requested) ? requested : 'mixed')
