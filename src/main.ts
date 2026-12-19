/// <reference types="vite/client" />
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { letters, optionLetters, orderedFields, rollKey, scoreSheet, type Option, type PaperLayout } from './paper';
import './style.css';

type Settings = { url: string; key: string; api: string; token: string; dpi: number };
type Question = { id: string; question_text: string; correct_option: string; type: string; option_a: string; option_b: string; option_c: string; option_d: string };
type Quiz = { id: string; title: string; question_count: number; is_random: boolean };
type Section = { academic_year: string; class: string; section: string; student_count?: number };
type Assignment = Section & { id: string };
type Sheet = { page: number; responses: Record<string, string>; error: string | null; warnings?: string[]; multiple_marks?: boolean; multiple_mark_fields?: string[]; included: boolean; reviewed: boolean; answerKey?: boolean };
type Template = { customLabels?: Record<string, string[]>; fieldBlocks: Record<string, { fieldLabels: string[]; fieldType?: string }> };

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => element<HTMLInputElement>(id);
const select = (id: string) => element<HTMLSelectElement>(id);
const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
const settingsKey = 'omr.local.settings';
const pinService = 'https://expressjs-api-intranet-nameserver.onrender.com/api/config/get';
const defaults: Settings = { url: '', key: '', api: import.meta.env.VITE_OMR_API_URL || 'http://127.0.0.1:8000', token: '', dpi: 200 };
let settings = { ...defaults };
try { settings = { ...defaults, ...JSON.parse(localStorage.getItem(settingsKey) || '{}') }; } catch { /* use defaults */ }

let db: SupabaseClient | null = null;
let userId = '';
let quiz: Quiz | undefined;
let quizzes: Quiz[] = [];
let questions: Question[] = [];
let sections: Section[] = [];
let assignments: Assignment[] = [];
let roster = new Map<string, string>();
let layout: PaperLayout | undefined;
let layoutDirty = false;
let templateNames: string[] = [];
let activeCode = 'default';
let rows: Sheet[] = [];
let scanJob = '';
let pendingImport: { id: string; payload: string } | undefined;
let previewUrl = '';
let busy = false;

element('app').innerHTML = `<main>
<h1>OMR quiz import</h1>
<section><h2>School and scanning settings</h2>
<form id="school"><label>School PIN<input id="pin" type="password" autocomplete="off" required></label><button>Connect school</button></form>
<form id="settings">
<label>Local OMR API<input id="api" type="url" value="${escape(settings.api)}" required></label>
<label>Local API token<input id="token" type="password" value="${escape(settings.token)}" required></label>
<label>PDF DPI<input id="dpi" type="number" min="100" max="300" value="${escape(settings.dpi)}" required></label>
<button>Save and test scanner</button></form>
</section>
<section><h2>Teacher sign-in</h2><form id="login">
<label>Email<input id="email" type="email" autocomplete="username" required></label>
<label>Password<input id="password" type="password" autocomplete="current-password" required></label>
<button>Sign in</button><button type="button" id="logout">Sign out</button></form>
<p id="identity">Signed out</p></section>
<section id="workspace" class="hidden">
<h2>Set up paper quiz</h2>
<label>Your MCQ quiz<select id="quiz"><option value="">Choose a quiz</option></select></label>
<button id="refresh">Refresh quizzes</button>
<div id="quiz-details" class="hidden">
<label>Class section from Ledger<select id="section-choice"></select></label><button id="assign">Assign quiz</button>
<label>Assigned class section<select id="assignment"></select></label>
<label>OMR template<select id="template"></select></label><button id="choose-template">Use this template</button>
<div id="layout"></div>
<h2>Scan and review</h2>
<label>Scanned sheets<input id="scans" type="file" accept="application/pdf,image/png,image/jpeg"></label>
<button id="process">Scan sheets</button><button id="clear">Clear local batch</button>
<div id="results"></div><div id="sheet-detail"></div>
<img id="preview" alt="Selected scanned sheet" hidden>
<label><input type="checkbox" id="approve"> I reviewed the included sheets and their printed answer order.</label>
<button id="upload" disabled>Save results to LevelUp</button>
</div></section>
<p id="message" role="status">Connect your school and sign in as a teacher.</p></main>`;

function message(value: unknown) {
  element('message').textContent = value && typeof value === 'object' && 'message' in value ? String(value.message) : String(value);
}

function publicKey(key: string) {
  if (key.startsWith('sb_publishable_')) return true;
  try {
    const payload = key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(payload)).role === 'anon';
  } catch { return false; }
}

function client() {
  if (!settings.url || !publicKey(settings.key)) throw new Error('Connect your school with its PIN first.');
  return db ??= createClient(settings.url, settings.key);
}

async function api(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + settings.token);
  let response: Response;
  try {
    response = await fetch(settings.api.replace(/\/$/, '') + path, { ...init, headers });
  } catch {
    // The browser gives no reason. Usually the scanner is not running, the address is wrong,
    // or Chrome is still waiting for (or was refused) permission to reach this computer's local network.
    throw new Error('Could not reach the local scanner at ' + settings.api +
      '. Check that the scanner is running and the address is right. If Chrome asks to allow local network access, choose Allow (or allow it in the site settings) and try again.');
  }
  if (!response.ok) throw new Error('Scanner request failed (HTTP ' + response.status + ').');
  return response;
}

async function action(work: () => Promise<void>) {
  if (busy) return;
  busy = true;
  const controls = Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('input, select, button'));
  const disabled = controls.map(control => control.disabled);
  controls.forEach(control => { control.disabled = true; });
  try { await work(); } catch (error) { message(error); }
  finally {
    controls.forEach((control, index) => { control.disabled = disabled[index]; });
    busy = false;
    updateUpload();
  }
}

function resetRows() {
  rows = [];
  pendingImport = undefined;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = '';
  element<HTMLImageElement>('preview').hidden = true;
  element('results').replaceChildren();
  element('sheet-detail').replaceChildren();
  input('approve').checked = false;
  updateUpload();
}

function revokeApproval() {
  input('approve').checked = false;
  updateUpload();
}

function updateUpload() {
  element<HTMLButtonElement>('upload').disabled = busy || !layout || layoutDirty || !select('assignment').value ||
    !input('approve').checked || !rows.some(row => row.included && !row.answerKey);
}

function formatSection(section: Section) {
  return [section.academic_year, 'Class ' + section.class, section.section].filter(Boolean).join(' · ');
}

function setOptions(id: string, options: { value: string; label: string }[], placeholder: string) {
  select(id).replaceChildren(new Option(placeholder, ''), ...options.map(option => new Option(option.label, option.value)));
}

async function loadTemplates() {
  const names: string[] = await (await api('/templates')).json();
  templateNames = [...new Set(['120q', 'pragathi_200q', ...names])].filter(name => names.includes(name));
  setOptions('template', templateNames.map(name => ({ value: name, label: name })), 'Choose a template');
  if (layout && templateNames.includes(layout.template_name)) select('template').value = layout.template_name;
}

element('settings').onsubmit = event => {
  event.preventDefault();
  void action(async () => {
    const url = new URL(input('api').value);
    if (url.username || url.password || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
      throw new Error('Use an HTTPS scanner URL or an HTTP loopback address.');
    }
    const dpi = Number(input('dpi').value);
    if (!Number.isInteger(dpi) || dpi < 100 || dpi > 300) throw new Error('DPI must be 100–300.');
    settings = { ...settings, api: url.href, dpi, token: input('token').value.trim() };
    localStorage.setItem(settingsKey, JSON.stringify(settings));
    await loadTemplates();
    message('Scanner connected.');
  });
};

element('school').onsubmit = event => {
  event.preventDefault();
  void action(async () => {
    const pin = input('pin').value.trim();
    input('pin').value = '';
    const response = await fetch(pinService, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid: '', pin }), signal: AbortSignal.timeout(30000) });
    const data = await response.json();
    if (!response.ok || data.success !== true || !data.config) throw new Error('The school PIN could not be resolved.');
    const config = data.config;
    const url = new URL(String(config.url || config.projectUrl || config.supabaseUrl || config.project_url));
    const key = String(config.anonKey || config.apiKey || config.supabaseAnonKey || config.anon_key || '');
    if (url.protocol !== 'https:' || url.username || url.password || !publicKey(key)) {
      throw new Error('The school must provide a Supabase HTTPS URL and public key.');
    }
    if (db && settings.url !== url.origin) await db.auth.signOut({ scope: 'local' });
    settings = { ...settings, url: url.origin, key };
    localStorage.setItem(settingsKey, JSON.stringify(settings));
    db = null;
    clearIdentity();
    message('School connected. Sign in with the teacher account you use in LevelUp.');
  });
};

function clearIdentity() {
  userId = '';
  quiz = undefined;
  layout = undefined;
  roster.clear();
  resetRows();
  element('identity').textContent = 'Signed out';
  element('workspace').classList.add('hidden');
}

async function authorize() {
  const { data, error } = await client().auth.getUser();
  if (error || !data.user) throw new Error('Sign in with your LevelUp teacher account.');
  userId = data.user.id;
  element('identity').textContent = data.user.email || 'Signed in';
  element('workspace').classList.remove('hidden');
  await loadQuizzes();
}

element('login').onsubmit = event => {
  event.preventDefault();
  void action(async () => {
    const password = input('password').value;
    input('password').value = '';
    const { error } = await client().auth.signInWithPassword({ email: input('email').value, password });
    if (error) throw error;
    await authorize();
    message('Choose your quiz.');
  });
};

element('logout').onclick = () => action(async () => {
  const { error } = await client().auth.signOut({ scope: 'local' });
  if (error) throw error;
  clearIdentity();
  message('Signed out.');
});

async function loadQuizzes() {
  const { data, error } = await client().from('quizzes').select('id,title,question_count,is_random')
    .eq('teacher_id', userId).is('choice_set_count', null).order('created_at', { ascending: false });
  if (error) throw error;
  quizzes = data;
  setOptions('quiz', quizzes.map(item => ({ value: item.id, label: item.title })), 'Choose a quiz');
  quiz = undefined;
  resetRows();
  element('quiz-details').classList.add('hidden');
}

element('refresh').onclick = () => action(loadQuizzes);
select('quiz').onchange = () => action(async () => {
  resetRows();
  roster.clear();
  layout = undefined;
  quiz = quizzes.find(item => item.id === select('quiz').value);
  element('quiz-details').classList.add('hidden');
  if (!quiz) return;
  const id = quiz.id;
  const [links, available, saved, assigned] = await Promise.all([
    client().from('quiz_questions').select('id, question_bank(id,question_text,correct_option,type,option_a,option_b,option_c,option_d)').eq('quiz_id', id).order('id'),
    client().rpc('omr_quiz_sections', { p_quiz: id }),
    client().from('quiz_omr_layouts').select('*').eq('quiz_id', id).maybeSingle(),
    client().from('quiz_section_assignments').select('id,academic_year,class,section').eq('quiz_id', id),
  ]);
  for (const result of [links, available, saved, assigned]) if (result.error) throw result.error;
  questions = links.data!.map(link => link.question_bank) as unknown as Question[];
  if (quiz.is_random || !questions.length || questions.length !== quiz.question_count ||
    questions.some(question => question?.type.toUpperCase() !== 'MCQ') ||
    new Set(questions.map(question => question.id)).size !== questions.length) {
    throw new Error('Choose a quiz with a fixed set of unique MCQ questions.');
  }
  sections = available.data ?? [];
  assignments = assigned.data ?? [];
  layout = saved.data as PaperLayout | undefined;
  layoutDirty = false;
  activeCode = Object.keys(layout?.question_fields ?? {})[0] ?? 'default';
  setOptions('section-choice', sections.map((section, index) => ({ value: String(index), label: formatSection(section) })), 'Choose a class section');
  showAssignments();
  setOptions('template', templateNames.map(name => ({ value: name, label: name })), 'Choose a template');
  if (layout) select('template').value = layout.template_name;
  renderLayout();
  element('quiz-details').classList.remove('hidden');
  if (settings.token && !templateNames.length) await loadTemplates();
});

function showAssignments(selected = '') {
  setOptions('assignment', assignments.map(assignment => ({ value: assignment.id, label: formatSection(assignment) })), 'Choose an assignment');
  select('assignment').value = selected;
}

element('assign').onclick = () => action(async () => {
  const choice = select('section-choice').value;
  const section = choice ? sections[Number(choice)] : undefined;
  if (!quiz || !section) throw new Error('Choose a Ledger class section.');
  const { data, error } = await client().rpc('assign_omr_quiz', {
    p_quiz: quiz.id, p_year: section.academic_year, p_class: section.class, p_section: section.section,
  });
  if (error) throw error;
  if (!assignments.some(assignment => assignment.id === data.id)) assignments.push(data);
  showAssignments(data.id);
  await loadRoster();
  message('Quiz assigned.');
});

async function loadRoster() {
  roster.clear();
  if (quiz && select('assignment').value) {
    const { data, error } = await client().rpc('omr_section_roster', { p_quiz: quiz.id, p_assignment: select('assignment').value });
    if (error) throw error;
    for (const record of data as { roll_number: string; student_name: string }[]) {
      const number = rollKey(record.roll_number);
      if (number !== null) roster.set(number, record.student_name);
    }
  }
  rows.forEach(row => { row.reviewed = false; });
  renderResults();
  revokeApproval();
}

select('assignment').onchange = () => action(loadRoster);

function expandFields(labels: string[]) {
  return labels.flatMap(label => {
    const match = /^([a-z_]*)(\d+)\.\.(\d+)$/i.exec(label);
    if (!match) return [label];
    const start = Number(match[2]);
    const count = Number(match[3]) - start + 1;
    if (count < 1 || count > 1000) throw new Error('Invalid scanner template field range.');
    return Array.from({ length: count }, (_, index) => match[1] + (start + index));
  });
}

element('choose-template').onclick = () => action(async () => {
  const name = select('template').value;
  if (!name || !templateNames.includes(name)) throw new Error('Choose an available scanner template.');
  const template: Template = await (await api('/templates/' + encodeURIComponent(name))).json();
  const fields = Object.values(template.fieldBlocks).flatMap(block => expandFields(block.fieldLabels));
  const digits = template.customLabels?.Roll_no;
  if (!digits || questions.some((_, index) => !fields.includes('q' + (index + 1)))) {
    throw new Error('The selected template needs a Roll_no field and enough numbered questions.');
  }
  if (scanJob) {
    await api('/jobs/' + scanJob, { method: 'DELETE' });
    scanJob = '';
  }
  const booklet = fields.includes('booklet_code') ? 'booklet_code' : null;
  const codes = booklet ? [...letters] : ['default'];
  layout = {
    template_name: name, roll_field: 'Roll_no', roll_digits: expandFields(digits).length, booklet_field: booklet,
    question_fields: Object.fromEntries(codes.map(code => [code, Object.fromEntries(questions.map((question, index) =>
      ['q' + (index + 1), { question_id: question.id }]))])),
    answer_key: Object.fromEntries(codes.map(code => [code, Object.fromEntries(questions.map(question =>
      [question.id, { correct_options: optionLetters(question.correct_option), selection_mode: 'all' }]))])),
    attempt_sections: [], points_correct: 3, points_wrong: -1, points_skipped: 0,
  };
  activeCode = codes[0];
  layoutDirty = true;
  resetRows();
  renderLayout();
  message('Edit the question order and key for each booklet, then save the layout.');
});

function markLayoutEdited() {
  layoutDirty = true;
  rows.forEach(row => { row.reviewed = false; });
  renderResults();
  revokeApproval();
}

function renderLayout() {
  if (!layout) { element('layout').replaceChildren(); return; }
  const current = layout;
  const limit = current.attempt_sections[0];
  element('layout').innerHTML = `
    <p>${escape(current.template_name)} · ${current.roll_digits} roll digits</p>
    <label>Booklet<select id="booklet">${Object.keys(current.question_fields).map(code => `<option>${escape(code)}</option>`).join('')}</select></label>
    <div id="printed-questions" class="scroll"></div>
    <div class="scoring"><label>Correct<input id="right" type="number" min="1" max="100" value="${current.points_correct}"></label>
    <label>Wrong<input id="wrong" type="number" min="-100" max="0" value="${current.points_wrong}"></label>
    <label>Skipped<input id="skipped" type="number" min="-100" max="0" value="${current.points_skipped}"></label></div>
    <details><summary>Optional section attempt limit</summary><p>When a student marks too many answers, review the flagged sheet. The first answers in print order count.</p>
    <label>First question<input id="limit-first" type="number" min="1" value="${limit?.first ?? ''}"></label>
    <label>Last question<input id="limit-last" type="number" min="1" value="${limit?.last ?? ''}"></label>
    <label>Maximum attempts<input id="limit-count" type="number" min="1" value="${limit?.limit ?? ''}"></label></details>
    <button id="save-layout">Save layout</button><button id="print">Print question paper</button>
    <button id="blank-sheet">Open blank sheet</button>
    <label>Open your own printable blank PDF<input id="blank-file" type="file" accept="application/pdf"></label>`;
  select('booklet').value = activeCode;
  select('booklet').onchange = () => { activeCode = select('booklet').value; renderQuestionMap(); };
  for (const [id, key] of [['right', 'points_correct'], ['wrong', 'points_wrong'], ['skipped', 'points_skipped']] as const) {
    input(id).onchange = () => { current[key] = input(id).valueAsNumber; markLayoutEdited(); };
  }
  for (const id of ['limit-first', 'limit-last', 'limit-count']) input(id).onchange = () => {
    const [first, last, limit] = ['limit-first', 'limit-last', 'limit-count'].map(field => input(field).valueAsNumber);
    current.attempt_sections = [first, last, limit].every(Number.isNaN) ? [] : [{ first, last, limit }, ...current.attempt_sections.slice(1)];
    markLayoutEdited();
  };
  element('save-layout').onclick = () => action(async () => {
    if (!quiz) return;
    const rules = [current.points_correct, current.points_wrong, current.points_skipped, ...current.attempt_sections.flatMap(group => Object.values(group))];
    if (!rules.every(Number.isInteger)) throw new Error('Enter complete whole-number scoring settings.');
    const { data, error } = await client().rpc('save_quiz_omr_layout', { p_quiz: quiz.id, p_layout: current });
    if (error) throw error;
    layout = data;
    layoutDirty = false;
    renderLayout();
    renderResults();
    message('Paper layout and answer key saved.');
  });
  element('print').onclick = printPaper;
  element('blank-sheet').onclick = () => action(async () => {
    try {
      const response = await api('/templates/' + encodeURIComponent(current.template_name) + '/blank');
      openBlank(await response.blob());
    } catch (error) {
      if (error instanceof Error && error.message.includes('HTTP 404')) {
        throw new Error('This template has no bundled blank sheet. Open the official blank PDF with the file picker.');
      }
      throw error;
    }
  });
  input('blank-file').onchange = () => {
    const file = input('blank-file').files?.[0];
    if (file) openBlank(file);
  };
  renderQuestionMap();
}

function openBlank(blob: Blob) {
  const url = URL.createObjectURL(blob);
  window.open(url, '_blank', 'noopener,noreferrer');
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function renderQuestionMap() {
  if (!layout) return;
  const current = layout;
  const code = activeCode;
  const fields = current.question_fields[code];
  const target = element('printed-questions');
  target.replaceChildren();
  for (const [field, mapping] of orderedFields(fields)) {
    const row = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = field.toUpperCase();
    row.append(legend);
    const chooser = document.createElement('select');
    chooser.setAttribute('aria-label', field + ' question');
    chooser.replaceChildren(...questions.map(question => new Option(question.question_text, question.id)));
    chooser.value = mapping.question_id;
    chooser.onchange = () => { mapping.question_id = chooser.value; markLayoutEdited(); renderQuestionMap(); };
    row.append(chooser);
    const key = current.answer_key[code][mapping.question_id];
    if (!key) { target.append(row); continue; }
    for (const letter of letters) {
      const label = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = key.correct_options.includes(letter);
      check.onchange = () => {
        key.correct_options = letters.filter(option => option === letter ? check.checked : key.correct_options.includes(option));
        if (key.correct_options.length <= 1) key.selection_mode = 'all';
        markLayoutEdited();
        renderQuestionMap();
      };
      label.append(check, ' ' + letter);
      row.append(label);
    }
    const rule = document.createElement('select');
    rule.setAttribute('aria-label', field + ' selection rule');
    rule.append(new Option('Student must select all correct options', 'all'), new Option('Any one correct option is sufficient for full marks', 'any'));
    rule.value = key.selection_mode;
    rule.disabled = key.correct_options.length <= 1;
    rule.onchange = () => { key.selection_mode = rule.value === 'any' ? 'any' : 'all'; markLayoutEdited(); };
    row.append(rule);
    const order = document.createElement('input');
    order.setAttribute('aria-label', field + ' printed option order');
    order.placeholder = 'Printed order, e.g. ABCD';
    order.maxLength = 4;
    order.value = letters.map(letter => mapping.options?.[letter] ?? letter).join('');
    order.onchange = () => {
      const value = order.value.toUpperCase();
      if (value.length !== 4 || optionLetters(value).length !== 4) {
        message('Printed order must use A, B, C and D exactly once.');
        order.value = letters.map(letter => mapping.options?.[letter] ?? letter).join('');
        return;
      }
      mapping.options = Object.fromEntries(letters.map((letter, index) => [letter, value[index]])) as Record<Option, Option>;
      markLayoutEdited();
    };
    row.append(order);
    target.append(row);
  }
}

function printPaper() {
  if (!layout || !quiz) return;
  const page = window.open('', '_blank');
  if (!page) { message('Allow pop-ups to print the question paper.'); return; }
  const current = layout;
  const paper = orderedFields(current.question_fields[activeCode]).map(([field, mapping]) => {
    const question = questions.find(item => item.id === mapping.question_id)!;
    const options = letters.map((letter, index) => {
      const actual = mapping.options?.[letter] ?? letter;
      const option = question['option_' + actual.toLowerCase() as 'option_a' | 'option_b' | 'option_c' | 'option_d'];
      return `<div>${current.template_name === 'pragathi_200q' ? index + 1 : letter}. ${escape(option)}</div>`;
    }).join('');
    return `<section><h3>${field.slice(1)}. ${escape(question.question_text)}</h3>${options}</section>`;
  }).join('');
  page.document.write(`<!doctype html><html lang="en"><title>${escape(quiz.title)}</title>
  <style>body{font:16px system-ui;margin:2rem}section{break-inside:avoid;margin:1rem 0}h3{margin:.25rem 0}</style>
  <h1>${escape(quiz.title)}</h1>${current.booklet_field ? '<p>Booklet ' + escape(activeCode) + '</p>' : ''}
  ${current.attempt_sections.map(group => `<p>Questions ${group.first}–${group.last}: attempt up to ${group.limit}.</p>`).join('')}
  ${paper}</html>`);
  page.document.close();
  page.print();
}

element('process').onclick = () => action(async () => {
  if (!layout || layoutDirty || !select('assignment').value) throw new Error('Save a layout and choose the assigned section first.');
  const file = input('scans').files?.[0];
  if (!file) throw new Error('Choose a scanned PDF or image.');
  if (scanJob) await api('/jobs/' + scanJob, { method: 'DELETE' });
  scanJob = '';
  resetRows();
  const form = new FormData();
  form.set('pdf', file);
  form.set('template', layout.template_name);
  form.set('dpi', String(settings.dpi));
  const created = await (await api('/jobs', { method: 'POST', body: form })).json();
  scanJob = created.id;
  const deadline = Date.now() + 16 * 60 * 1000;
  while (Date.now() < deadline) {
    const result = await (await api('/jobs/' + scanJob)).json();
    if (result.status === 'failed') throw new Error(result.error || 'Scanning failed.');
    if (result.status === 'completed') {
      rows = (result.rows as Sheet[]).map(row => ({ ...row, included: !row.error, reviewed: false }));
      renderResults();
      message('Scanned ' + rows.length + ' page(s). Review roll numbers and answers before importing.');
      return;
    }
    message('Scanning locally…');
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  throw new Error('The scan exceeded its time limit.');
});

function codeFor(row: Sheet) {
  if (!layout?.booklet_field) return 'default';
  return row.responses[layout.booklet_field]?.trim().toUpperCase() ?? '';
}

function reviewFor(row: Sheet) {
  const current = layout!;
  const rawRoll = row.responses[current.roll_field]?.trim() ?? '';
  const roll = rollKey(rawRoll);
  const code = codeFor(row);
  const student = roll === null ? '' : roster.get(roll) ?? '';
  const fields = current.question_fields[code] ?? {};
  const answers = Object.fromEntries(Object.keys(fields).map(field => [field, row.responses[field]?.trim().toUpperCase() ?? '']));
  const invalid = Object.keys(fields).some(field => !Object.hasOwn(row.responses, field) || !/^[A-D]{0,4}$/.test(answers[field]));
  const duplicate = rows.some(other => other !== row && other.included && !other.answerKey
    && roll !== null && rollKey(other.responses[current.roll_field] ?? '') === roll);
  const blocking = row.error || (!roll || rawRoll.length > current.roll_digits ? 'Missing or invalid roll number'
    : !student ? 'Roll number is outside the assigned section' : !current.question_fields[code] ? 'Missing or invalid booklet code'
      : invalid ? 'Correct the missing or invalid answer fields' : duplicate ? 'Repeated roll number' : '');
  const score = current.question_fields[code] ? scoreSheet(current, code, answers) : null;
  const idConflict = row.multiple_mark_fields?.some(field => !/^q\d+$/.test(field));
  const flags = [
    rawRoll.length > 0 && rawRoll.length < current.roll_digits ? 'Short roll number' : '',
    score?.doubleMarks ? score.doubleMarks + ' multiple mark(s) on single-answer questions' : '',
    score?.extra ? score.extra + ' answer(s) beyond the section limit' : '',
    idConflict || (!row.multiple_mark_fields && row.multiple_marks) ? 'Check multiple marks in the scan' : '',
    ...(row.warnings ?? []),
  ].filter(Boolean);
  return { rawRoll, student, code, answers, blocking, score, flags };
}

function renderResults() {
  if (!layout || !rows.length) { element('results').replaceChildren(); return; }
  element('results').innerHTML = `<div class="scroll"><table><thead><tr><th>Page</th><th>Include</th><th>Roll</th><th>Student</th><th>Score</th><th>Review</th></tr></thead><tbody>
    ${rows.map((row, index) => {
    const check = reviewFor(row);
    const state = row.answerKey ? 'Answer-key page' : [check.blocking, ...check.flags].filter(Boolean).join(' · ');
    return `<tr><td><button data-sheet="${index}">Sheet ${row.page}</button></td>
    <td><input type="checkbox" data-include="${index}" aria-label="Include sheet ${row.page}" ${row.included && !row.answerKey ? 'checked' : ''} ${row.error || row.answerKey ? 'disabled' : ''}></td>
    <td>${escape(check.rawRoll)}</td><td>${escape(check.student)}</td>
    <td>${row.answerKey || !check.score ? '—' : check.score.score + ' / ' + check.score.maximum}</td>
    <td>${row.reviewed ? 'Reviewed' : ''} ${escape(state)}</td></tr>`;
  }).join('')}</tbody></table></div>`;
  element('results').querySelectorAll<HTMLInputElement>('[data-include]').forEach(control => control.onchange = () => {
    rows[Number(control.dataset.include)].included = control.checked;
    rows[Number(control.dataset.include)].reviewed = false;
    renderResults();
    revokeApproval();
  });
  element('results').querySelectorAll<HTMLButtonElement>('[data-sheet]').forEach(control => control.onclick = () => editSheet(Number(control.dataset.sheet)));
}

function editSheet(index: number) {
  if (!layout) return;
  const current = layout;
  const row = rows[index];
  const scannedKey = rows.find(entry => entry.answerKey);
  const code = codeFor(row) || activeCode;
  const fieldMap = current.question_fields[code] ?? current.question_fields[activeCode];
  element('sheet-detail').innerHTML = `<h3>Review sheet ${row.page}</h3><button id="view-scan">Show scan</button>
    <label>Roll number<input id="edit-roll" value="${escape(row.responses[current.roll_field])}"></label>
    ${current.booklet_field ? `<label>Booklet code<select id="edit-code"><option value="">Choose</option>${Object.keys(current.question_fields).map(value => `<option>${escape(value)}</option>`).join('')}</select></label>` : ''}
    <label><input id="sheet-key" type="checkbox" ${row.answerKey ? 'checked' : ''}> Exclude as a scanned answer key</label>
    <div class="scroll"><table><thead><tr><th>Field</th><th>Response</th><th>Correct options</th><th>Scanned key</th></tr></thead>
    <tbody>${orderedFields(fieldMap).map(([field, mapping]) =>
    `<tr><td>${field}</td><td><input aria-label="${field} response" data-answer="${field}" value="${escape(row.responses[field])}" maxlength="4"></td>
    <td>${escape(current.answer_key[code]?.[mapping.question_id]?.correct_options.join(', '))}</td><td>${escape(scannedKey?.responses[field])}</td></tr>`).join('')}</tbody></table></div>
    <button id="review-sheet">${row.answerKey ? 'Save as answer key' : 'Mark reviewed'}</button>`;
  if (current.booklet_field) {
    select('edit-code').value = codeFor(row);
    select('edit-code').onchange = () => {
      row.responses[current.booklet_field!] = select('edit-code').value;
      row.responses[current.roll_field] = input('edit-roll').value.trim();
      row.reviewed = false;
      editSheet(index);
      revokeApproval();
    };
  }
  input('sheet-key').onchange = () => {
    row.answerKey = input('sheet-key').checked;
    row.included = !row.answerKey && !row.error;
    if (row.answerKey) rows.forEach(other => { if (other !== row) other.answerKey = false; });
    revokeApproval();
    renderResults();
    editSheet(index);
  };
  element('review-sheet').onclick = () => {
    row.responses[current.roll_field] = input('edit-roll').value.trim();
    for (const field of element('sheet-detail').querySelectorAll<HTMLInputElement>('[data-answer]')) {
      row.responses[field.dataset.answer!] = field.value.trim().toUpperCase();
    }
    const check = reviewFor(row);
    row.reviewed = !row.answerKey && !check.blocking;
    renderResults();
    revokeApproval();
    message(row.answerKey ? 'Answer-key page excluded. Compare it with the saved key in the review table.'
      : check.blocking || 'Sheet reviewed.');
  };
  element('view-scan').onclick = () => action(async () => {
    let response: Response;
    try { response = await api('/jobs/' + scanJob + '/pages/' + row.page + '/marked'); }
    catch { response = await api('/jobs/' + scanJob + '/pages/' + row.page + '/page'); }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(await response.blob());
    const preview = element<HTMLImageElement>('preview');
    preview.src = previewUrl;
    preview.hidden = false;
  });
}

input('approve').onchange = updateUpload;
element('upload').onclick = () => action(async () => {
  if (!quiz || !layout || layoutDirty || !input('approve').checked) throw new Error('Save the layout and approve the reviewed batch first.');
  const sheets = rows.filter(row => row.included && !row.answerKey);
  if (!sheets.length || sheets.some(row => !row.reviewed || reviewFor(row).blocking)) {
    throw new Error('Review every included sheet and resolve its roll number and booklet before importing.');
  }
  const revision = layout.updated_at;
  const students = sheets.map(row => {
    const reviewed = reviewFor(row);
    return { roll_number: reviewed.rawRoll, booklet_code: reviewed.code, answers: reviewed.answers, layout_revision: revision };
  });
  const assignment = select('assignment').value;
  const payload = JSON.stringify({ quiz: quiz.id, assignment, students });
  if (pendingImport && pendingImport.payload !== payload) {
    throw new Error('This batch has an import attempt. Restore the prior review to retry, or clear the batch and scan again.');
  }
  pendingImport ??= { id: crypto.randomUUID(), payload };
  const { data, error } = await client().rpc('import_omr_batch_v2', {
    p_batch: pendingImport.id, p_quiz: quiz.id, p_assignment: assignment, p_students: students,
  });
  if (error) {
    if (/^P0001$|^22|^23/.test(error.code ?? '')) pendingImport = undefined;
    throw error;
  }
  message('Saved ' + data.imported + ' result(s) to LevelUp.' + (data.replayed ? ' This batch was already saved.' : ''));
});

element('clear').onclick = () => action(async () => {
  if (scanJob) await api('/jobs/' + scanJob, { method: 'DELETE' });
  scanJob = '';
  resetRows();
  message('Local scan batch cleared.');
});

if (settings.url && settings.key) {
  void action(async () => {
    const { data } = await client().auth.getSession();
    if (data.session) await authorize();
  });
}
