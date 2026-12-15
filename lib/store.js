'use strict';
// Settings and project list, kept as JSON files in the data folder.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.WRITING_APP_DATA || path.join(__dirname, '..', 'data');

function defaults() {
  return {
    active: 'kobold',
    activeProject: null,
    theme: 'auto',
    globalInstructions: '', // sent first with every request, in every project
    fontSize: 19,
    connections: [
      {
        id: 'kobold', type: 'kobold', name: 'KoboldCpp',
        baseUrl: 'http://127.0.0.1:5001', exePath: '', modelsDir: '', lastModel: '', extraArgs: '',
        editorModel: '', editorContextLength: 16384, // the editor (reasoning) model, loaded in place of the writing one
        contextLength: 16384, maxOutput: 400, temperature: 0.9, trimIncomplete: true, passageWords: 300, editorMaxOutput: 4000, minP: 0.05, repPen: 1.05, promptStyle: 'chat',
      },
      { id: 'openrouter', type: 'openai', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: '', model: '', contextLength: 32000, maxOutput: 500, temperature: 0.9, trimIncomplete: true, passageWords: 300, editorMaxOutput: 4000 },
      { id: 'openai', type: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: '', model: '', contextLength: 32000, maxOutput: 500, temperature: 0.9, trimIncomplete: true, passageWords: 300, editorMaxOutput: 4000 },
      { id: 'anthropic', type: 'anthropic', name: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: '', model: '', contextLength: 32000, maxOutput: 500, temperature: 0.9, trimIncomplete: true, passageWords: 300, editorMaxOutput: 4000 },
      // Writes placeholder text that reports what the request carried. For checking the app without a model.
      { id: 'sample', type: 'sample', name: 'Sample (no model)', contextLength: 8192, maxOutput: 200, temperature: 0.9, trimIncomplete: true, passageWords: 300, editorMaxOutput: 4000 },
    ],
  };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

const configFile = path.join(DATA_DIR, 'config.json');
const projectsFile = path.join(DATA_DIR, 'projects.json');

let config = null;
let projects = null;

function loadConfig() {
  if (config) return config;
  const d = defaults();
  const saved = readJson(configFile, {});
  config = Object.assign({}, d, saved);
  // Make sure every built-in connection exists and has every field.
  const byId = new Map((saved.connections || []).map((c) => [c.id, c]));
  config.connections = d.connections.map((c) => Object.assign({}, c, byId.get(c.id) || {}));
  return config;
}
function saveConfig() { writeJson(configFile, config); }

function loadProjects() {
  if (!projects) projects = readJson(projectsFile, []);
  return projects;
}
function saveProjects() { writeJson(projectsFile, projects); }

function newProject(name, vaultPath) {
  return {
    id: crypto.randomBytes(5).toString('hex'),
    name, vaultPath,
    documentPath: '', instructionsPath: '', memory: '', authorsNote: '',
    lore: {}, loreDefault: 'keyword', loreBudgetPct: 25, scanWords: 1000,
  };
}

function getConnection(id) {
  return loadConfig().connections.find((c) => c.id === id) || null;
}

// What the browser is allowed to see: API keys are never sent back.
function publicConfig() {
  const c = loadConfig();
  return Object.assign({}, c, {
    connections: c.connections.map((conn) => {
      const out = Object.assign({}, conn);
      if ('apiKey' in out) {
        out.hasKey = !!conn.apiKey;
        out.keyHint = conn.apiKey ? conn.apiKey.slice(-4) : '';
        delete out.apiKey;
      }
      return out;
    }),
  });
}

module.exports = { DATA_DIR, loadConfig, saveConfig, loadProjects, saveProjects, newProject, getConnection, publicConfig };
