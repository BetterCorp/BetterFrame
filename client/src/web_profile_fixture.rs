use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

struct Sample {
    document: String,
    phase: String,
    entity: usize,
    storage: Vec<Option<String>>,
    cookie: Option<String>,
}

pub struct Fixture {
    pub origin: String,
    samples: Arc<Mutex<Vec<Sample>>>,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Fixture {
    pub fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let samples = Arc::new(Mutex::new(Vec::new()));
        let records = samples.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let shutdown = stop.clone();
        let worker = thread::spawn(move || {
            while !shutdown.load(Ordering::Acquire) {
                let Ok((mut stream, _)) = listener.accept() else {
                    thread::sleep(Duration::from_millis(5));
                    continue;
                };
                let records = records.clone();
                thread::spawn(move || {
                stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut reader = BufReader::new(&stream);
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or_default() == 0 { return; }
                let target = line.split_whitespace().nth(1).unwrap_or("/").to_string();
                let mut cookie = None;
                loop {
                    line.clear();
                    if reader.read_line(&mut line).unwrap_or_default() == 0 || line.trim().is_empty() {
                        break;
                    }
                    if let Some((header, value)) = line.split_once(':') {
                        if header.eq_ignore_ascii_case("Cookie") {
                            cookie = value.trim().split("; ").find_map(|value| {
                                value.strip_prefix("bf_entity=").map(str::to_string)
                            });
                        }
                    }
                }
                let address = url::Url::parse(&format!("http://fixture.invalid{target}")).unwrap();
                let segments: Vec<_> = address.path().split('/').skip(1).collect();
                let mut headers = String::new();
                let mut body = String::new();
                match segments.as_slice() {
                    ["page", entity] => {
                        let entity = entity.parse::<usize>().unwrap();
                        let template = r#"<script>
const entity = '__ENTITY__';
const documentKey = Date.now().toString(36) + Math.random().toString(36).slice(2);
let db;
window.getFixture = async (path) => {
  for (let attempt = 0; attempt < 4; attempt++) {
    try { return await fetch(path); }
    catch (error) {
      if (attempt === 3) throw new Error(path + ': ' + error.message);
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
};
function request(action) {
  return new Promise((resolve, reject) => {
    action.onsuccess = () => resolve(action.result ?? null);
    action.onerror = () => reject(action.error);
  });
}
window.report = async (phase) => {
  const match = await (await caches.open('bf-isolation')).match('/profile-value');
  const data = [
    localStorage.getItem('who'), sessionStorage.getItem('who'),
    await request(db.transaction('values').objectStore('values').get('who')),
    match ? await match.text() : null
  ];
  await getFixture('/sample/' + phase + '/' + entity + '?document=' + documentKey + '&values=' + encodeURIComponent(JSON.stringify(data)));
};
(async () => {
  const opening = indexedDB.open('bf-isolation', 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore('values');
  db = await request(opening);
  await report('before');
  localStorage.setItem('who', entity);
  sessionStorage.setItem('who', entity);
  await request(db.transaction('values', 'readwrite').objectStore('values').put(entity, 'who'));
  await (await caches.open('bf-isolation')).put('/profile-value', new Response(entity));
  await getFixture('/cookie/' + entity);
  await report('ready');
})().catch(err => fetch('/error?message=' + encodeURIComponent(String(err))));
</script>"#;
                        body = template.replace("__ENTITY__", &entity.to_string());
                    }
                    ["cookie", entity] => {
                        let entity = entity.parse::<usize>().unwrap();
                        headers = format!("Set-Cookie: bf_entity={entity}; Path=/; Max-Age=3600; HttpOnly\r\n");
                    }
                    ["sample", phase, entity] | ["auto-auth", phase, entity] => {
                        let fields: std::collections::HashMap<_, _> = address.query_pairs().collect();
                        let document = fields.get("document").map_or("", |value| value.as_ref());
                        let data = fields.get("values").map_or("[]", |value| value.as_ref());
                        let entity = entity.parse().unwrap();
                        let mut records = records.lock().unwrap();
                        if !records.iter().any(|sample: &Sample| sample.entity == entity
                            && sample.phase == *phase && sample.document == document)
                        {
                            records.push(Sample {
                                document: document.to_string(),
                                phase: phase.to_string(),
                                entity,
                                storage: serde_json::from_str(data).unwrap(),
                                cookie,
                            });
                        }
                    }
                    ["error"] => eprintln!("fixture browser error: {target}"),
                    _ => (),
                }
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n{headers}Content-Length: {}\r\n\r\n{body}", body.len());
                });
            }
        });
        Self { origin, samples, stop, worker: Some(worker) }
    }

    pub fn bundle(&self, display_name: &str, physical_index: u32) -> Value {
        let layouts: Vec<_> = (0..2).map(|layout| {
            let first = if layout == 0 { 0 } else { 4 };
            let last = if layout == 0 { 4 } else { 5 };
            let cells: Vec<_> = (first..last).map(|slot| json!({
                "view_id":format!("slot-{slot}"), "entity_id":format!("entity-{}", slot % 4),
                "row":0,"col":slot % 4,"row_span":1,"col_span":1,
                "content_type":"web","web_url":format!("{}/page/{slot}", self.origin),
                "smart_url":{"login_detect_url":"/page","session_check_interval_ms":0,"steps":[
                    {"type":"javascript","script":format!("await window.getFixture('/auto-auth/auto-auth/{slot}?document=' + documentKey)")}
                ]},
            })).collect();
            json!({"id":format!("layout-{layout}"),"name":"Storage fixture","grid_cols":4,
                "grid_rows":1,"is_default":layout == 0,"priority":"normal","resets_idle_timer":false,"cells":cells})
        }).collect();
        json!({"kiosk_id":"browser-isolation","kiosk_name":"Browser isolation","version":"1","cameras":[],
            "displays":[{"id":"display","name":display_name,"physical_index":physical_index,
                "width_px":1280,"height_px":720,"idle_timeout_seconds":0,"sleep_timeout_seconds":0,"layouts":layouts}]})
    }

    pub fn received(&self, phase: &str, entities: std::ops::Range<usize>, visits: usize) -> bool {
        let samples = self.samples.lock().unwrap();
        entities.into_iter().all(|entity| {
            samples.iter().filter(|sample| sample.phase == phase && sample.entity == entity).count() >= visits
        })
    }

    pub fn assert_samples(&self, phase: &str, entities: std::ops::Range<usize>, visit: usize, cleared: bool) {
        let samples = self.samples.lock().unwrap();
        for entity in entities {
            let sample = samples.iter().filter(|sample| sample.phase == phase && sample.entity == entity)
                .nth(visit).expect("missing profile sample");
            let expected = (!cleared).then(|| entity.to_string());
            assert_eq!(sample.cookie, expected, "{phase} cookie for entity {entity}");
            assert_eq!(sample.storage, vec![expected; 4], "{phase} browser storage for entity {entity}");
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if std::thread::panicking() {
            let samples = self.samples.lock().unwrap();
            eprintln!("received {:?} at browser test failure", samples.iter().map(|sample| (&sample.phase, sample.entity)).collect::<Vec<_>>());
        }
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() { let _ = worker.join(); }
    }
}
