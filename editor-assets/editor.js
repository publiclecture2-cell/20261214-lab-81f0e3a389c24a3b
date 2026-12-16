const WIDTH = 1080;
const HEIGHT = 1350;
const API = '/api/card-admin';
const ASSETS = '/editor-assets/';
const FONTS = {
  bookk: 'BookkMyungjo, Batang, serif',
  sans: 'system-ui, "Noto Sans CJK KR", sans-serif',
  mono: 'monospace'
};
const $ = id => document.getElementById(id);
const canvas = $('canvas');
const context = canvas.getContext('2d');
const overlay = $('overlay');
const messages = $('status');
const fontsReady = Promise.all([document.fonts.load('400 40px BookkMyungjo'), document.fonts.load('700 40px BookkMyungjo')]).catch(() => {});
const images = new Map();
const undo = [];
const names = ['text','font','size','color','weight','align'];
let deck;
let active = 0;
let selected = '';
let busy = false;
let dirty = false;
let paint = 0;
let drag;
let replacement = false;

const card = () => deck.cards[active];
const layer = () => card().layers.find(item => item.id === selected);
const bound = (number, min, max) => Math.min(max,Math.max(min,number));
const snapshot = () => ({deck:structuredClone(deck),active,selected});
const remember = () => {
  undo.push(snapshot());
  if (undo.length > 60) undo.shift();
  dirty = true;
  updateButtons();
};
const setStatus = message => { messages.value = message; };
const canLeave = () => !dirty || confirm('저장하지 않은 편집 내용이 있습니다. 다른 카드뉴스를 열까요?');

function makeDeck(data = {}) {
  return {
    id:crypto.randomUUID(), revision:0, title:'새 카드뉴스', source:'',
    cards:Array.from({length:4},() => ({id:crypto.randomUUID(),background:'#fffaf0',layers:[]})),
    ...data
  };
}

async function request(path, options) {
  const response = await fetch(API + path,options);
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(result.error || '요청을 완료하지 못했습니다.');
  }
  return response;
}

async function run(operation) {
  if (busy) return;
  busy = true;
  setStatus('처리 중입니다.');
  updateButtons();
  try {
    await operation();
  } catch (error) {
    setStatus(error.message || '처리하지 못했습니다. 다시 시도해 주세요.');
  } finally {
    busy = false;
    updateButtons();
  }
}

function updateButtons() {
  $('undo').disabled = busy || !undo.length;
  $('save').disabled = busy;
  $('delete').disabled = busy || !deck?.revision;
  $('earlier').disabled = busy || active === 0;
  $('later').disabled = busy || active === 3;
  for (const id of ['new','import','open','download','add-title','add-text','add-image','replace','remove']) $(id).disabled = busy;
}

function loadImage(asset) {
  if (!images.has(asset)) {
    const image = new Image();
    image.src = API + '/media/' + asset;
    images.set(asset,image.decode().then(() => image).catch(() => {
      images.delete(asset);
      return null;
    }));
  }
  return images.get(asset);
}

function lines(ctx, message, width) {
  return message.split('\n').flatMap(paragraph => {
    if (ctx.measureText(paragraph).width <= width) return [paragraph];
    const wrapped = [];
    let line = '';
    for (const part of paragraph.match(/\S+\s*|\s+/gu) || []) {
      if (line && ctx.measureText(line + part.trimEnd()).width > width) {
        wrapped.push(line.trimEnd());
        line = '';
      }
      for (const character of part) {
        if (line && ctx.measureText(line + character).width > width && character.trim()) {
          wrapped.push(line.trimEnd());
          line = '';
        }
        line += character;
      }
    }
    wrapped.push(line.trimEnd());
    return wrapped;
  });
}

function drawText(ctx, item) {
  let size = item.size;
  let wrapped;
  for (;;) {
    ctx.font = item.weight + ' ' + size + 'px ' + FONTS[item.font];
    wrapped = lines(ctx,item.text,item.w - 8);
    if (wrapped.length * size * 1.2 <= item.h || size <= 1) break;
    size = Math.max(1, Math.floor(size * .91));
  }
  const measured = ctx.measureText('동네일보');
  const rising = measured.fontBoundingBoxAscent ?? size * .86;
  const sinking = measured.fontBoundingBoxDescent ?? size * .14;
  const leading = size * 1.2;
  ctx.fillStyle = item.color;
  ctx.textAlign = item.align;
  ctx.textBaseline = 'alphabetic';
  const x = item.x + {left:4,center:item.w/2,right:item.w-4}[item.align];
  const baseline = item.y + (leading + rising - sinking)/2;
  wrapped.forEach((line,index) => ctx.fillText(line,x,baseline + index * leading,item.w - 8));
}

function drawImage(ctx, item, image) {
  if (!image) return;
  const scale = Math.min(item.w/image.naturalWidth,item.h/image.naturalHeight);
  const width = image.naturalWidth * scale;
  const height = image.naturalHeight * scale;
  ctx.drawImage(image,item.x+(item.w-width)/2,item.y+(item.h-height)/2,width,height);
  if (item.shade) {
    const shade = ctx.createLinearGradient(0,item.y,0,item.y+item.h);
    shade.addColorStop(0,'rgba(6,24,40,.62)');
    shade.addColorStop(.52,'rgba(6,24,40,.12)');
    shade.addColorStop(1,'rgba(6,24,40,.75)');
    ctx.fillStyle = shade;
    ctx.fillRect(item.x,item.y,item.w,item.h);
  }
}

function draw(ctx, current, assets) {
  ctx.fillStyle = current.background;
  ctx.fillRect(0,0,WIDTH,HEIGHT);
  for (const [index,item] of current.layers.entries()) {
    if (item.kind === 'image') drawImage(ctx,item,assets[index]);
    else drawText(ctx,item);
  }
}

function loadAssets(current) {
  return Promise.all(current.layers.map(item => item.kind === 'image' ? loadImage(item.asset) : null));
}

function renderCanvas() {
  const ticket = ++paint;
  const current = structuredClone(card());
  const drawCurrent = async () => {
    await fontsReady;
    const assets = await loadAssets(current);
    if (ticket !== paint) return;
    draw(context,current,assets);
    if (assets.some((asset,i) => !asset && current.layers[i].kind === 'image')) {
      setStatus('불러오지 못한 이미지가 있습니다. 파일을 교체할 수 있습니다.');
    }
  };
  drawCurrent();
}

function locate(element, item) {
  element.style.left = (100*item.x/WIDTH) + '%';
  element.style.top = (100*item.y/HEIGHT) + '%';
  element.style.width = (100*item.w/WIDTH) + '%';
  element.style.height = (100*item.h/HEIGHT) + '%';
}

function layerLabel(item,index) {
  const title = item.kind === 'image' ? '이미지' : (item.text.split('\n')[0].trim() || '텍스트');
  return (index+1) + '. ' + title.slice(0,32);
}

function drawOverlay() {
  overlay.replaceChildren();
  for (const [index,item] of card().layers.entries()) {
    const element = document.createElement('div');
    element.className = 'layer';
    element.dataset.id = item.id;
    element.setAttribute('aria-label',layerLabel(item,index));
    element.tabIndex = 0;
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'resize';
    handle.textContent = '↘';
    handle.setAttribute('aria-label','상자 크기 조절');
    element.append(handle);
    locate(element,item);
    overlay.append(element);
    element.addEventListener('focus', () => select(item.id));
  }
  select(selected);
}

function select(id) {
  selected = id;
  const current = layer();
  for (const element of overlay.children) {
    const isSelected = element.dataset.id === id;
    element.classList.toggle('selected',isSelected);
    element.firstElementChild.hidden = !isSelected;
  }
  $('layers').value = id;
  $('text-options').hidden = current?.kind !== 'text';
  $('replace').hidden = current?.kind !== 'image';
  $('remove').hidden = !current;
  if (current?.kind === 'text') {
    for (const name of names) $(name).value = current[name];
  }
}

function render() {
  $('title').value = deck.title;
  $('source').value = deck.source;
  $('background').value = card().background;
  const pages = $('pages');
  pages.replaceChildren(...deck.cards.map((item,index) => {
    const button = document.createElement('button');
    button.textContent = index+1 + '장';
    button.setAttribute('aria-current',String(index === active));
    button.addEventListener('click',() => {
      if (busy) return;
      active = index;
      selected = '';
      render();
    });
    return button;
  }));
  $('layers').replaceChildren(new Option('상자를 선택하세요',''),
    ...card().layers.map((item,index) => new Option(layerLabel(item,index),item.id)));
  renderCanvas();
  drawOverlay();
  updateButtons();
}

function useDeck(next) {
  deck = next;
  active = 0;
  selected = '';
  undo.length = 0;
  dirty = false;
  render();
}

async function listDecks() {
  const rows = await (await request('/decks')).json();
  $('projects').replaceChildren(new Option('저장된 카드뉴스',''),...rows.map(row => new Option(row.title,row.id)));
  $('projects').value = deck.id;
  return rows;
}

function change(callback) {
  if (busy) return;
  remember();
  callback();
  render();
}

overlay.addEventListener('pointerdown',event => {
  const element = event.target.closest('.layer');
  if (!element || busy || event.button !== 0) return;
  select(element.dataset.id);
  const item = layer();
  drag = {
    id:event.pointerId, item, element, start:{...item}, x:event.clientX, y:event.clientY,
    resize:event.target.matches('.resize'), before:snapshot(), moved:false
  };
  overlay.setPointerCapture(event.pointerId);
  event.preventDefault();
});
overlay.addEventListener('pointermove',event => {
  if (!drag || drag.id !== event.pointerId) return;
  const size = overlay.getBoundingClientRect();
  const dx = Math.round((event.clientX-drag.x)*WIDTH/size.width);
  const dy = Math.round((event.clientY-drag.y)*HEIGHT/size.height);
  const {item,start} = drag;
  if (drag.resize) {
    item.w = bound(start.w+dx,32,WIDTH-item.x);
    item.h = bound(start.h+dy,32,HEIGHT-item.y);
  } else {
    item.x = bound(start.x+dx,0,WIDTH-item.w);
    item.y = bound(start.y+dy,0,HEIGHT-item.h);
  }
  drag.moved ||= dx !== 0 || dy !== 0;
  locate(drag.element,item);
  renderCanvas();
});
overlay.addEventListener('lostpointercapture',() => {
  if (drag?.moved) {
    undo.push(drag.before);
    if (undo.length>60) undo.shift();
    dirty = true;
    updateButtons();
  }
  drag = null;
});
$('layers').addEventListener('change',event => select(event.target.value));
$('undo').onclick = () => {
  const previous = undo.pop();
  if (!previous) return;
  ({deck,active,selected} = previous);
  dirty = true;
  render();
  setStatus('편집을 되돌렸습니다.');
};

for (const name of ['title','source']) {
  $(name).addEventListener('change',event => {
    if (!busy && event.target.value !== deck[name]) {
      remember();
      deck[name] = event.target.value.trim();
    }
  });
}
$('background').addEventListener('change',event => change(() => {card().background = event.target.value;}));
for (const name of names.filter(key => key !== 'text')) {
  $(name).addEventListener('change',event => {
    const item = layer();
    if (!item) return;
    const text = event.target.value;
    change(() => {item[name] = name === 'size' ? bound(Math.round(Number(text)),18,240) : name === 'weight' ? Number(text) : text;});
  });
}
$('text').addEventListener('focus',() => {
  if (layer() && !busy) remember();
});
$('text').addEventListener('input',event => {
  if (!layer() || busy) return;
  layer().text = event.target.value;
  dirty = true;
  renderCanvas();
});
$('text').addEventListener('change',() => {
  const index = card().layers.findIndex(item => item.id === selected);
  if (index >= 0) $('layers').options[index+1].text = layerLabel(layer(),index);
});
function appendLayer(item) {
  if (card().layers.length >= 20) {
    setStatus('카드 한 장에는 상자를 20개까지 추가할 수 있습니다.');
    return;
  }
  change(() => {card().layers.push(item);selected = item.id;});
}
function addText(title) {
  const item = {
    id:crypto.randomUUID(),kind:'text',text:title?'제목':'본문',x:80,y:title?100:380,w:920,h:title?250:330,
    font:'bookk',size:title?105:60,color:'#18271f',weight:title?700:400,align:'left'
  };
  appendLayer(item);
  if (selected === item.id) {$('text').focus();$('text').select();}
}
$('add-title').onclick = () => addText(true);
$('add-text').onclick = () => addText(false);
$('remove').onclick = () => change(() => {
  card().layers = card().layers.filter(item => item.id !== selected);
  selected = '';
});

function reorder(offset) {
  change(() => {
    const destination = active + offset;
    [deck.cards[active],deck.cards[destination]] = [deck.cards[destination],deck.cards[active]];
    active = destination;
  });
}
$('earlier').onclick = () => reorder(-1);
$('later').onclick = () => reorder(1);

async function upload(blob) {
  if (blob.size > 8*1024*1024) throw new Error('이미지는 8MB까지 올릴 수 있습니다.');
  const response = await request('/media',{method:'POST',body:blob});
  return (await response.json()).id;
}

$('add-image').onclick = () => {
  replacement = false;
  $('upload').click();
};
$('replace').onclick = () => {
  replacement = true;
  $('upload').click();
};
$('upload').onchange = () => {
  const file = $('upload').files[0];
  $('upload').value = '';
  if (!file) return;
  if (!replacement && card().layers.length >= 20) {
    setStatus('카드 한 장에는 상자를 20개까지 추가할 수 있습니다.');
    return;
  }
  run(async () => {
    const asset = await upload(file);
    remember();
    if (replacement && layer()?.kind === 'image') {
      Object.assign(layer(),{asset,shade:false});
    } else {
      const item = {id:crypto.randomUUID(),kind:'image',asset,x:0,y:0,w:WIDTH,h:HEIGHT};
      if (card().layers.length) Object.assign(item,{x:90,y:630,w:900,h:650});
      card().layers.push(item);
      selected = item.id;
    }
    render();
    setStatus('이미지를 올렸습니다. 저장을 누르면 배치가 보관됩니다.');
  });
};

$('import').onclick = () => {
  if (!canLeave()) return;
  run(async () => {
    const response = await fetch(ASSETS + 'skating.json');
    if (!response.ok) throw new Error('서울광장 카드뉴스를 불러오지 못했습니다.');
    const data = await response.json();
    await Promise.all(data.cards.map(async card => {
      const item = card.layers.find(layer => layer.kind === 'image');
      const response = await fetch(ASSETS + item.asset);
      if (!response.ok) throw new Error('배경 이미지를 불러오지 못했습니다.');
      item.asset = await upload(await response.blob());
    }));
    useDeck(makeDeck(data));
    dirty = true;
    setStatus('서울광장 카드뉴스를 불러왔습니다. 저장하면 다시 편집할 수 있습니다.');
  });
};

$('new').onclick = () => {
  if (!canLeave()) return;
  useDeck(makeDeck());
  $('projects').value = '';
  localStorage.removeItem('dongne-admin-deck');
  setStatus('빈 카드 4장을 만들었습니다.');
};
async function open(id) {
  useDeck(await (await request('/decks/' + id)).json());
  $('projects').value = id;
  localStorage.setItem('dongne-admin-deck',id);
  setStatus('저장된 카드뉴스를 열었습니다.');
}
$('open').onclick = () => {
  const id = $('projects').value;
  if (id && canLeave()) run(() => open(id));
};
$('save').onclick = () => run(async () => {
  const {id,revision,title,source,cards} = deck;
  if (!title.trim()) throw new Error('기사 제목을 입력해 주세요.');
  if ($('source').value && !$('source').checkValidity()) throw new Error('원문 주소를 확인해 주세요.');
  const response = await request('/decks/' + id,{
    method:'PUT',headers:{'Content-Type':'application/json','If-Match':String(revision)},
    body:JSON.stringify({title,source,cards})
  });
  deck.revision = (await response.json()).revision;
  dirty = false;
  undo.length = 0;
  localStorage.setItem('dongne-admin-deck',id);
  await listDecks();
  setStatus('카드 4장과 기사 정보를 저장했습니다.');
});
$('delete').onclick = () => {
  if (!deck.revision || !confirm('저장된 카드뉴스 4장을 삭제할까요?')) return;
  run(async () => {
    await request('/decks/' + deck.id,{method:'DELETE',headers:{'If-Match':String(deck.revision)}});
    localStorage.removeItem('dongne-admin-deck');
    useDeck(makeDeck());
    await listDecks();
    setStatus('카드뉴스를 삭제했습니다.');
  });
};

$('download').onclick = () => run(async () => {
  const current = structuredClone(card());
  const output = document.createElement('canvas');
  output.width = WIDTH;
  output.height = HEIGHT;
  await fontsReady;
  const assets = await loadAssets(current);
  if (assets.some((asset,index) => !asset && current.layers[index].kind === 'image')) throw new Error('이미지가 열린 뒤 다시 시도해 주세요.');
  draw(output.getContext('2d'), current, assets);
  const blob = await new Promise(resolve => output.toBlob(resolve,'image/png'));
  if (!blob) throw new Error('PNG를 만들지 못했습니다.');
  const path = '/exports/' + deck.id + '/' + current.id;
  await request(path,{method:'PUT',body:blob});
  const saved = await (await request(path)).blob();
  const url = URL.createObjectURL(saved);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'dongne-feed-card-' + (active+1) + '.png';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
  setStatus('PNG를 보관하고 내려받았습니다.');
});
window.addEventListener('beforeunload',event => {
  if (dirty) event.preventDefault();
});

useDeck(makeDeck());
await run(async () => {
  const rows = await listDecks();
  const id = localStorage.getItem('dongne-admin-deck');
  if (rows.some(row => row.id === id)) await open(id);
  else setStatus('저장된 카드뉴스를 열거나 새 카드 4장을 편집하세요.');
});
