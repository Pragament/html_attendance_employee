// Optional face login for a shared office device. Everything runs on this device:
// faces are found with BlazeFace and compared with a face-recognition model (both from the
// Human library, in the browser). Face data is kept only in this browser's storage and is never
// uploaded. The PIN always keeps working.
//
// How it works:
// 0. Ask first: after a PIN login, the employee is asked whether this device may learn their face.
//    Nothing is saved until they agree.
// 1. Auto setup: after they agree, their punch selfies are checked. The first good selfies are saved
//    as their face samples on this device, if they match each other and no other employee.
// 2. Test: later punch selfies are compared with the samples, and the result is shown.
// 3. Once the last few tests all recognise the employee, their next PIN login asks whether to turn
//    on face login (never on the shared PIN screen, where someone else could answer).
// 4. Face login: on the PIN screen, "Log in with face" opens the camera and logs in the recognised
//    employee of this organization.

const HUMAN_VERSION = '3.3.6';
const HUMAN_URL = `https://cdn.jsdelivr.net/npm/@vladmandic/human@${HUMAN_VERSION}/dist/human.esm.js`;
const MODELS_URL = `https://cdn.jsdelivr.net/npm/@vladmandic/human@${HUMAN_VERSION}/models/`;

// Similarity is 0..1. Measured on test photos: the same person scored above 0.76 in 99% of pairs,
// different people below 0.57 in 99% of pairs. Change these here if real results need it.
const MATCH = 0.7;        // a face must score at least this against the employee's samples
const MARGIN = 0.1;       // ...and beat every other employee on this device by this much
const SAMPLES_NEEDED = 3; // selfies learned before testing starts
const MAX_SAMPLES = 6;
const TESTS_NEEDED = 3;   // the last 3 tests must all pass before face login is offered
const ASK_AGAIN_DAYS = 7; // after "Not now" or "Turn off"
const LOGIN_FRAMES = 2;   // face login needs the same person in 2 frames in a row
const LOGIN_TIMEOUT_MS = 20000;
const STORE_KEY = 'attendly_face_v1';

// ---------- Storage (this device only) ----------
function load() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || { people: {} }; } catch { return { people: {} }; }
}
function save(data) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(data)); return true; } catch (e) { console.warn('Face data not saved:', e); return false; }
}
const keyOf = (orgId, empId) => `${orgId}:${empId}`;
const peopleIn = (data, orgId) => Object.values(data.people).filter((p) => p.orgId === orgId);
// Keep the stored numbers short; 4 decimals do not change the result.
const pack = (embedding) => Array.from(embedding, (v) => Math.round(v * 1e4) / 1e4);
const pct = (v) => `${Math.round(v * 100)}%`;

// ---------- Models ----------
let humanPromise = null;
function getHuman() {
  if (!humanPromise) {
    humanPromise = (async () => {
      const { Human } = await import(HUMAN_URL);
      const human = new Human({
        modelBasePath: MODELS_URL,
        debug: false,
        cacheSensitivity: 0, // every call is a separate photo, never reuse an earlier result
        face: {
          enabled: true,
          detector: { rotation: true, maxDetected: 2, minConfidence: 0.5 }, // BlazeFace
          mesh: { enabled: true },          // aligns the face before it is compared
          iris: { enabled: false },
          description: { enabled: true },   // the face-recognition numbers
          emotion: { enabled: false },
          antispoof: { enabled: false },
          liveness: { enabled: false },
        },
        body: { enabled: false }, hand: { enabled: false }, object: { enabled: false },
        gesture: { enabled: false }, segmentation: { enabled: false },
      });
      await human.load();
      await human.warmup();
      return human;
    })();
    humanPromise.catch(() => { humanPromise = null; }); // try again next time
  }
  return humanPromise;
}

// Finds exactly one clear face and returns its numbers, or a reason it could not.
async function analyze(source) {
  const human = await getHuman();
  const result = await human.detect(source);
  const width = source.videoWidth || source.width;
  // The closest (largest) face is the person at the device; people further back are ignored.
  const faces = result.face.filter((f) => f.score >= 0.6).sort((x, y) => y.box[2] - x.box[2]);
  if (faces.length === 0) return { reason: 'No face found' };
  if (faces.length > 1 && faces[1].box[2] > faces[0].box[2] * 0.75) return { reason: 'Two faces are close to the camera' };
  const face = faces[0];
  if (face.box[2] < width * 0.12) return { reason: 'Face too far from the camera' };
  if (!face.embedding || face.embedding.length === 0) return { reason: 'Face not clear enough' };
  return { embedding: face.embedding, similarity: (a, b) => human.match.similarity(a, b) };
}

const recentTests = (person) => person.tests.filter((t) => !t.skipped).slice(-TESTS_NEEDED);
const passedRecentTests = (person) => {
  const recent = recentTests(person);
  return recent.length === TESTS_NEEDED && recent.every((t) => t.ok);
};
const otherText = (t) => (t.other === null || t.other === undefined ? 'no one else on this device yet' : `next closest person ${pct(t.other)}`);
const bestScore = (embedding, samples, similarity) =>
  samples.reduce((best, sample) => Math.max(best, similarity(embedding, sample)), 0);
const worstScore = (embedding, samples, similarity) =>
  samples.reduce((worst, sample) => Math.min(worst, similarity(embedding, sample)), 1);
const recently = (time) => time && Date.now() - time < ASK_AGAIN_DAYS * 864e5;
const readyToOffer = (person) => person && person.consented && !person.enabled && !recently(person.declinedAt) && passedRecentTests(person);
function newPerson(employee, org) {
  return {
    orgId: org.id, empId: employee.id, employeeId: employee.employee_id, name: employee.name,
    samples: [], tests: [], enabled: false, consented: false, optedOut: false, askedAt: null, declinedAt: null,
  };
}

// ---------- Small UI helpers (reuse the app's own styles) ----------
const $ = (id) => document.getElementById(id);
function toast(message, type = 'info', duration = 4000) {
  const box = $('toast-container');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  box.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 300); }, duration);
}
function make(tag, props = {}, children = []) {
  const el = Object.assign(document.createElement(tag), props);
  for (const child of [].concat(children)) el.append(child);
  return el;
}
function modal(id) {
  let overlay = $(id);
  if (!overlay) {
    overlay = make('div', { className: 'modal-overlay', id }, make('div', { className: 'modal-box' }));
    document.body.append(overlay);
  }
  return overlay;
}

// ---------- 1 + 2: learn and test from punch selfies ----------
async function learn(canvas, employee, org) {
  if (!canvas || !employee || !org) return;
  const person0 = load().people[keyOf(org.id, employee.id)];
  if (!person0 || !person0.consented) return; // only after the employee agreed
  let face;
  try { face = await analyze(canvas); } catch (e) { console.warn('Face check skipped:', e); return; }
  const data = load();
  const key = keyOf(org.id, employee.id);
  const person = data.people[key];
  if (!person || !person.consented) return;
  person.name = employee.name;
  const log = (entry) => { person.tests.push({ at: Date.now(), ...entry }); person.tests = person.tests.slice(-20); };
  if (!face.embedding) {
    log({ skipped: face.reason });
    save(data);
    toast(`Face check skipped: ${face.reason}.`, 'warning');
    return;
  }
  const others = peopleIn(data, org.id).filter((p) => p !== person && p.samples.length);
  const scored = others.map((p) => ({ p, s: bestScore(face.embedding, p.samples, face.similarity) })).sort((x, y) => y.s - x.s);

  if (person.samples.length < SAMPLES_NEEDED) {
    // Never learn a face that is already saved for another employee.
    if (scored.length && scored[0].s >= MATCH) {
      log({ skipped: `looks like ${scored[0].p.name}'s saved face` });
      save(data);
      toast(`Face setup: photo not saved, it looks like ${scored[0].p.name}'s saved face on this device. If this is your face, ${scored[0].p.name}'s face data is wrong: ${scored[0].p.name} should log in with their PIN and tap "Delete my face data", then you can set up again.`, 'warning', 9000);
      return;
    }
    // Setup photos must all be the same person. If this one doesn't match, start again from it.
    if (person.samples.length && worstScore(face.embedding, person.samples, face.similarity) < MATCH) {
      person.samples = [pack(face.embedding)];
      log({ skipped: 'did not match earlier setup photos, setup started again' });
      save(data);
      toast(`Face setup: this photo didn't match your earlier ones, so setup started again (1 of ${SAMPLES_NEEDED}).`, 'warning');
      return;
    }
    person.samples.push(pack(face.embedding));
    save(data);
    toast(`Face login setup: ${person.samples.length} of ${SAMPLES_NEEDED} photos learned on this device.`, 'info');
    return;
  }

  // Test: own samples versus every other employee of this organization on this device.
  const own = bestScore(face.embedding, person.samples, face.similarity);
  const other = scored.length ? scored[0].s : 0;
  const ok = own >= MATCH && own - other >= MARGIN;
  log({ own: +own.toFixed(3), other: scored.length ? +other.toFixed(3) : null, ok });
  // A passed test is a good recent photo: keep a few, so changes like glasses or a haircut are learned.
  if (ok) {
    const recentSamples = [...person.samples.slice(SAMPLES_NEEDED), pack(face.embedding)];
    person.samples = person.samples.slice(0, SAMPLES_NEEDED).concat(recentSamples.slice(-(MAX_SAMPLES - SAMPLES_NEEDED)));
  }
  save(data);
  toast(`Face check: ${pct(own)} match (needs ${pct(MATCH)}) ${ok ? '✓' : '✗'}`, ok ? 'success' : 'warning');
  // The question is asked at this employee's next PIN login, not here on the shared PIN screen.
  if (readyToOffer(person)) toast('Face checks passed. At your next PIN login you can turn on face login.', 'success', 6000);
}

// ---------- 0: ask before learning ----------
function askConsent(employee, org) {
  const key = keyOf(org.id, employee.id);
  const data = load();
  const person = data.people[key] || (data.people[key] = newPerson(employee, org));
  person.askedAt = Date.now();
  save(data);
  const overlay = modal('face-consent-modal');
  const yes = make('button', { className: 'btn btn-primary', textContent: 'Yes, set it up' });
  const no = make('button', { className: 'btn btn-outline', textContent: 'Not now' });
  overlay.firstChild.replaceChildren(
    make('h3', { textContent: `🙂 Set up face login, ${employee.name}?` }),
    make('div', { className: 'sub', textContent: `If you agree, your next ${SAMPLES_NEEDED} punch selfies are used to learn your face, and the ones after are checked. After ${TESTS_NEEDED} correct checks you can choose to log in with your face.` }),
    make('div', { className: 'sub', textContent: 'Your face data stays only on this device and is never uploaded. Your PIN always keeps working, and you can delete your face data any time.' }),
    make('div', { className: 'btn-group' }, [no, yes]),
  );
  const close = () => overlay.classList.remove('open');
  yes.onclick = () => {
    const fresh = load();
    const p = fresh.people[key] || (fresh.people[key] = newPerson(employee, org));
    p.consented = true;
    p.optedOut = false;
    save(fresh);
    close();
    toast('Face login setup is on. Your next punch selfies will be used.', 'success');
    renderDashStatus();
  };
  no.onclick = () => { close(); renderDashStatus(); };
  overlay.classList.add('open');
}

// ---------- 3: prompt after accurate results ----------
function offerFaceLogin(key) {
  const data = load();
  const person = data.people[key];
  if (!person || !person.consented) return;
  const recent = recentTests(person);
  const overlay = modal('face-offer-modal');
  const box = overlay.firstChild;
  const yes = make('button', { className: 'btn btn-primary', textContent: 'Enable face login' });
  const no = make('button', { className: 'btn btn-outline', textContent: 'Not now' });
  box.replaceChildren(
    make('h3', { textContent: `🙂 Log in with your face, ${person.name}?` }),
    make('div', { className: 'sub', textContent: `This device recognised you in ${recent.length} of ${recent.length} punch selfies.` }),
    make('ul', { style: 'margin:0 0 12px 18px;font-size:14px;' },
      recent.map((t) => make('li', { textContent: `${new Date(t.at).toLocaleString()}: ${pct(t.own)} match (needs ${pct(MATCH)}), ${otherText(t)}` }))),
    make('div', { className: 'sub', textContent: 'Next time, tap “Log in with face” instead of typing your PIN. Your face data stays only on this device, and your PIN keeps working.' }),
    make('div', { className: 'btn-group' }, [no, yes]),
  );
  const close = () => overlay.classList.remove('open');
  yes.onclick = () => {
    const fresh = load();
    if (fresh.people[key]) { fresh.people[key].enabled = true; save(fresh); }
    close();
    toast('Face login is on for this device.', 'success');
    refreshPinButton();
    renderDashStatus();
  };
  no.onclick = () => {
    const fresh = load();
    if (fresh.people[key]) { fresh.people[key].declinedAt = Date.now(); save(fresh); }
    close();
    renderDashStatus();
  };
  overlay.classList.add('open');
}

// ---------- Dashboard: status, results, turn off, delete ----------
let dashContext = null;
// Called when the dashboard opens, i.e. right after this employee logged in.
function showForEmployee(employee, org) {
  dashContext = employee && org ? { employee, org } : null;
  renderDashStatus();
  if (!dashContext) return;
  const key = keyOf(org.id, employee.id);
  const person = load().people[key];
  if (person && person.consented) setTimeout(() => getHuman().catch(() => {}), 1500); // load the models in the background
  if (!person || (!person.consented && !person.optedOut && !recently(person.askedAt))) askConsent(employee, org);
  else if (readyToOffer(person)) offerFaceLogin(key);
}
function renderDashStatus() {
  const anchor = $('dash-employee-id');
  if (!anchor) return;
  let panel = $('face-dash-status');
  if (!panel) {
    panel = make('div', { id: 'face-dash-status', style: 'margin-top:8px;font-size:12px;color:var(--gray-500);text-align:center;' });
    anchor.after(panel);
  }
  if (!dashContext) { panel.replaceChildren(); return; }
  const { employee, org } = dashContext;
  const person = load().people[keyOf(org.id, employee.id)];
  const link = (text, onClick) => {
    const b = make('button', { type: 'button', textContent: text, style: 'background:none;border:0;padding:0;margin-left:8px;color:var(--primary);text-decoration:underline;cursor:pointer;font:inherit;' });
    b.onclick = onClick;
    return b;
  };
  let status;
  if (!person || !person.consented) status = 'Face login: not set up on this device.';
  else if (person.samples.length === 0) status = 'Face login: will learn from your next punch selfies (stored only on this device).';
  else if (person.samples.length < SAMPLES_NEEDED) status = `Face login: learning, ${person.samples.length} of ${SAMPLES_NEEDED} photos.`;
  else if (person.enabled) status = 'Face login: on for this device.';
  else {
    status = `Face login: testing, ${recentTests(person).filter((t) => t.ok).length} of ${TESTS_NEEDED} recent checks passed.`;
  }
  const items = [status];
  if (!person || !person.consented) items.push(link('Set up face login', () => askConsent(employee, org)));
  if (person && person.consented && person.tests.length) items.push(link('Results', () => showResults(employee, org)));
  if (person && person.enabled) items.push(link('Turn off', () => setEnabled(employee, org, false)));
  if (person && person.consented && !person.enabled && passedRecentTests(person)) items.push(link('Turn on', () => offerFaceLogin(keyOf(org.id, employee.id))));
  if (person && (person.consented || person.samples.length)) items.push(link('Delete my face data', () => deleteMine(employee, org)));
  panel.replaceChildren(...items);
}
function setEnabled(employee, org, on) {
  const data = load();
  const person = data.people[keyOf(org.id, employee.id)];
  if (!person) return;
  person.enabled = on;
  if (!on) person.declinedAt = Date.now(); // don't ask again straight away
  save(data);
  toast(on ? 'Face login is on for this device.' : 'Face login is off. Your PIN still works.', 'info');
  renderDashStatus();
}
// "Delete my face data": removes the face data and keeps setup off until the employee turns it on again.
function deleteMine(employee, org) {
  const data = load();
  const key = keyOf(org.id, employee.id);
  data.people[key] = { ...newPerson(employee, org), optedOut: true };
  save(data);
  toast('Your face data was deleted from this device. Face login setup stays off until you turn it on.', 'info', 6000);
  renderDashStatus();
  refreshPinButton();
}
// Removes everything about an employee who no longer exists in the database.
function forget(orgId, empId) {
  const data = load();
  delete data.people[keyOf(orgId, empId)];
  save(data);
  renderDashStatus();
}
function showResults(employee, org) {
  const person = load().people[keyOf(org.id, employee.id)];
  const overlay = modal('face-results-modal');
  const close = make('button', { className: 'btn btn-outline', textContent: 'Close' });
  close.onclick = () => overlay.classList.remove('open');
  const rows = (person ? person.tests.slice().reverse() : []).map((t) => make('li', {
    textContent: t.skipped ? `${new Date(t.at).toLocaleString()}: skipped (${t.skipped})`
      : `${new Date(t.at).toLocaleString()}: ${pct(t.own)} match, ${otherText(t)} ${t.ok ? '✓ recognised' : '✗ not sure'}`,
  }));
  overlay.firstChild.replaceChildren(
    make('h3', { textContent: '🙂 Face check results' }),
    make('div', { className: 'sub', textContent: `${person ? person.samples.length : 0} photos learned. A check passes at ${pct(MATCH)} or more, and at least ${pct(MARGIN)} above anyone else on this device.` }),
    rows.length ? make('ul', { style: 'margin:0 0 12px 18px;font-size:13px;max-height:240px;overflow:auto;' }, rows)
      : make('div', { className: 'sub', textContent: 'No checks yet. They start after the first photos are learned.' }),
    make('div', { className: 'btn-group' }, [close]),
  );
  overlay.classList.add('open');
}

// ---------- 4: face login on the PIN screen ----------
let pinOrg = null;
function showForOrg(org) {
  pinOrg = org || null;
  refreshPinButton();
}
function refreshPinButton() {
  const anchor = $('pin-error');
  if (!anchor) return;
  let button = $('face-login-btn');
  if (!button) {
    button = make('button', { id: 'face-login-btn', className: 'btn btn-outline', type: 'button', textContent: '🙂 Log in with face', style: 'margin-top:8px;' });
    button.onclick = openFaceLogin;
    anchor.before(button);
  }
  button.style.display = pinOrg && peopleIn(load(), pinOrg.id).some((p) => p.consented && p.enabled) ? '' : 'none';
}

async function openFaceLogin() {
  if (!pinOrg) return;
  const org = pinOrg;
  const overlay = modal('face-login-modal');
  const video = make('video', { autoplay: true, playsInline: true, muted: true, style: 'width:100%;border-radius:12px;background:#000;transform:scaleX(-1);' });
  const status = make('div', { className: 'sub', textContent: 'Starting the camera…', style: 'margin-top:10px;text-align:center;' });
  const cancel = make('button', { className: 'btn btn-outline', textContent: 'Use PIN instead' });
  overlay.firstChild.replaceChildren(make('h3', { textContent: '🙂 Log in with face' }), video, status, make('div', { className: 'btn-group' }, [cancel]));
  overlay.classList.add('open');

  let stream = null;
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    overlay.classList.remove('open');
  };
  cancel.onclick = stop;

  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
    if (stopped) return stop();
    video.srcObject = stream;
    await video.play();
    status.textContent = 'Loading face recognition…';
    await getHuman();
  } catch (e) {
    status.textContent = 'Could not start the camera. Use your PIN.';
    console.warn(e);
    return;
  }

  const data = load();
  const everyone = peopleIn(data, org.id).filter((p) => p.consented && p.samples.length);
  const enabled = everyone.filter((p) => p.enabled);
  const started = Date.now();
  let candidate = null;
  let streak = 0;
  status.textContent = 'Look at the camera…';
  while (!stopped && Date.now() - started < LOGIN_TIMEOUT_MS) {
    const face = await analyze(video).catch(() => ({ reason: 'Face check failed' }));
    if (stopped) return;
    if (!face.embedding) {
      status.textContent = `${face.reason}. Look at the camera…`;
      streak = 0;
    } else {
      const scored = everyone.map((p) => ({ p, s: bestScore(face.embedding, p.samples, face.similarity) })).sort((a, b) => b.s - a.s);
      const [best, second] = scored;
      const ok = best && best.p.enabled && best.s >= MATCH && best.s - (second ? second.s : 0) >= MARGIN;
      if (ok && candidate === best.p) streak += 1;
      else if (ok) { candidate = best.p; streak = 1; } else { candidate = null; streak = 0; }
      status.textContent = ok ? `Recognising… ${pct(best.s)}` : 'Not recognised yet. Look straight at the camera…';
      if (streak >= LOGIN_FRAMES) {
        stop();
        document.dispatchEvent(new CustomEvent('attendly:face-login', { detail: { orgId: org.id, empId: candidate.empId } }));
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!stopped) status.textContent = enabled.length ? 'Face not recognised. Use your PIN.' : 'No one has turned on face login on this device yet.';
}

window.AttendlyFace = { learn, showForOrg, showForEmployee, forget, getHuman };
