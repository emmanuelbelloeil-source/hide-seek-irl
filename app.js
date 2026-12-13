import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const CLUE_INTERVAL_MS = 4 * 60 * 1000; // 4 minutes
const STALE_CLUE_MS = 4 * 60 * 1000 + 30 * 1000; // > 4 min 30 s = ancienne position
const STORAGE_GAME_KEY = 'hide_seek_irl_active_game_id';

const isConfigured =
  SUPABASE_URL &&
  SUPABASE_ANON_KEY &&
  !SUPABASE_URL.includes('VOTRE-PROJET') &&
  !SUPABASE_ANON_KEY.includes('VOTRE-CLE');

const supabase = isConfigured ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

const state = {
  userId: null,
  gameId: null,
  game: null,
  players: [],
  clues: [],
  signedUrls: new Map(), // photo_path -> url
  serverOffsetMs: 0,
  activeTab: 'main',
  selectedHiderId: null,
  clueFilterPlayerId: 'ALL',
  capturedBlob: null,
  capturedPreviewUrl: null,
  cameraStream: null,
  map: null,
  hiderMarkers: new Map(),
  seekerMarker: null,
  tempClueMarker: null,
  realtimeChannel: null,
  tickInterval: null
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function serverNow() {
  return Date.now() + state.serverOffsetMs;
}

function formatMMSS(ms) {
  const abs = Math.max(0, Math.floor(Math.abs(ms) / 1000));
  const m = String(Math.floor(abs / 60)).padStart(2, '0');
  const s = String(abs % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function formatTime(iso) {
  if (!iso) return '-';
  return new Date(iso).toLocaleTimeString('fr-FR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function formatDateTime(iso) {
  if (!iso) return '-';
  return new Date(iso).toLocaleString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatElapsed(iso) {
  if (!iso) return '-';
  const diffSec = Math.max(0, Math.floor((serverNow() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return `il y a ${diffSec} s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `il y a ${mins} min`;
  const hrs = Math.floor(mins / 60);
  return `il y a ${hrs} h ${mins % 60} min`;
}

function showAlert(msg, type = 'warn') {
  const el = $('globalAlert');
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.className = `banner banner-${type}`;
  el.textContent = msg;
  el.classList.remove('hidden');
}

function showView(viewId) {
  ['viewHome', 'viewCreate', 'viewJoin', 'viewLobby', 'viewGame', 'viewEnded'].forEach((id) => {
    $(id).classList.toggle('hidden', id !== viewId);
  });
}

function updateConnectionPill() {
  const pill = $('pillConn');
  if (navigator.onLine) {
    pill.textContent = 'En ligne';
    pill.className = 'pill pill-ok';
  } else {
    pill.textContent = 'Hors ligne';
    pill.className = 'pill pill-err';
  }
}

function setGpsPill(status) {
  const pill = $('pillGps');
  if (status === 'granted') {
    pill.textContent = 'GPS : Autorisé';
    pill.className = 'pill pill-ok';
  } else if (status === 'denied') {
    pill.textContent = 'GPS : Refusé';
    pill.className = 'pill pill-err';
  } else {
    pill.textContent = 'GPS : En attente';
    pill.className = 'pill pill-muted';
  }
}

function setCamPill(status) {
  const pill = $('pillCam');
  if (status === 'granted') {
    pill.textContent = 'Cam : Autorisée';
    pill.className = 'pill pill-ok';
  } else if (status === 'denied') {
    pill.textContent = 'Cam : Refusée';
    pill.className = 'pill pill-err';
  } else {
    pill.textContent = 'Cam : En attente';
    pill.className = 'pill pill-muted';
  }
}

async function initPermissionIndicators() {
  if (!navigator.permissions?.query) return;
  try {
    const geo = await navigator.permissions.query({ name: 'geolocation' });
    setGpsPill(geo.state);
    geo.onchange = () => setGpsPill(geo.state);
  } catch { /* Non supporté sur Safari iOS */ }

  try {
    const cam = await navigator.permissions.query({ name: 'camera' });
    setCamPill(cam.state);
    cam.onchange = () => setCamPill(cam.state);
  } catch { /* Non supporté sur Safari iOS */ }
}

async function syncServerTime() {
  if (!supabase) return;
  const t0 = Date.now();
  const { data, error } = await supabase.rpc('get_server_time');
  if (!error && data) {
    const t1 = Date.now();
    const serverMs = new Date(data).getTime();
    state.serverOffsetMs = serverMs - (t0 + (t1 - t0) / 2);
  }
}

async function ensureAnonAuth() {
  if (!supabase) throw new Error('Supabase non configuré dans config.js.');
  const { data: sessionData } = await supabase.auth.getSession();
  if (sessionData?.session?.user) {
    state.userId = sessionData.session.user.id;
    return state.userId;
  }
  const { data, error } = await supabase.auth.signInAnonymously();
  if (error) {
    throw new Error(`Authentification anonyme impossible : ${error.message}`);
  }
  state.userId = data.user.id;
  return state.userId;
}

function getMyPlayer() {
  return state.players.find((p) => p.user_id === state.userId) || null;
}

// ============================================================
// CHARGEMENT ET SYNCHRONISATION TEMPS RÉEL
// ============================================================

async function loadGameData(gameId) {
  const [{ data: game, error: gErr }, { data: players, error: pErr }, { data: clues, error: cErr }] =
    await Promise.all([
      supabase.from('games').select('*').eq('id', gameId).maybeSingle(),
      supabase.from('players').select('*').eq('game_id', gameId).order('joined_at', { ascending: true }),
      supabase.from('clues').select('*').eq('game_id', gameId).order('clue_number', { ascending: true })
    ]);

  if (gErr) throw gErr;
  if (!game) {
    localStorage.removeItem(STORAGE_GAME_KEY);
    throw new Error('Cette partie n’existe plus ou a été supprimée par l’organisateur.');
  }
  if (pErr) throw pErr;
  if (cErr) throw cErr;

  state.gameId = game.id;
  state.game = game;
  state.players = players || [];
  state.clues = clues || [];
  localStorage.setItem(STORAGE_GAME_KEY, game.id);

  await refreshSignedUrls();
  renderCurrentState();
}

async function refreshSignedUrls() {
  const missingPaths = state.clues
    .map((c) => c.photo_path)
    .filter((p) => p && !state.signedUrls.has(p));

  if (missingPaths.length === 0) return;

  await Promise.all(
    missingPaths.map(async (path) => {
      const { data, error } = await supabase.storage
        .from('clue-photos')
        .createSignedUrl(path, 3600);
      if (!error && data?.signedUrl) {
        state.signedUrls.set(path, data.signedUrl);
      }
    })
  );
}

function subscribeRealtime(gameId) {
  if (state.realtimeChannel) {
    supabase.removeChannel(state.realtimeChannel);
    state.realtimeChannel = null;
  }

  state.realtimeChannel = supabase
    .channel(`game-${gameId}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'games', filter: `id=eq.${gameId}` },
      async (payload) => {
        if (payload.eventType === 'DELETE') {
          cleanupActiveGame('La partie a été supprimée par l’organisateur.');
          return;
        }
        state.game = payload.new;
        renderCurrentState();
      }
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'players', filter: `game_id=eq.${gameId}` },
      async () => {
        const { data } = await supabase
          .from('players')
          .select('*')
          .eq('game_id', gameId)
          .order('joined_at', { ascending: true });
        if (data) {
          state.players = data;
          renderCurrentState();
        }
      }
    )
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'clues', filter: `game_id=eq.${gameId}` },
      async (payload) => {
        if (!state.clues.some((c) => c.id === payload.new.id)) {
          state.clues.push(payload.new);
          state.clues.sort((a, b) => a.clue_number - b.clue_number);
          await refreshSignedUrls();
          renderCurrentState();
        }
      }
    )
    .subscribe();
}

function cleanupActiveGame(message = '') {
  stopCameraStream();
  if (state.realtimeChannel && supabase) {
    supabase.removeChannel(state.realtimeChannel);
    state.realtimeChannel = null;
  }
  if (state.tickInterval) {
    clearInterval(state.tickInterval);
    state.tickInterval = null;
  }
  state.gameId = null;
  state.game = null;
  state.players = [];
  state.clues = [];
  state.signedUrls.clear();
  localStorage.removeItem(STORAGE_GAME_KEY);
  $('pillCam').classList.add('hidden');
  showView('viewHome');
  checkResumeBanner();
  if (message) showAlert(message, 'warn');
}

// ============================================================
// RENDU DES ÉCRANS
// ============================================================

function renderCurrentState() {
  if (!state.game) return;
  const me = getMyPlayer();
  if (!me) {
    cleanupActiveGame('Vous ne faites plus partie de ce salon.');
    return;
  }

  if (state.game.status === 'LOBBY') {
    $('pillCam').classList.add('hidden');
    showView('viewLobby');
    renderLobby(me);
  } else if (state.game.status === 'ACTIVE') {
    showView('viewGame');
    renderActiveGame(me);
  } else if (state.game.status === 'ENDED') {
    stopCameraStream();
    $('pillCam').classList.add('hidden');
    showView('viewEnded');
    renderEnded(me);
  }
}

function renderLobby(me) {
  const g = state.game;
  $('lobbyGameName').textContent = g.name;
  $('lobbyDurationBadge').textContent = `${g.duration_minutes} min`;
  $('lobbyCode').textContent = g.code;
  $('lobbyPlayerCount').textContent = String(state.players.length);

  const list = $('lobbyPlayersList');
  list.innerHTML = '';

  state.players.forEach((p) => {
    const li = document.createElement('li');
    li.className = 'player-item';

    const left = document.createElement('div');
    left.innerHTML = `<strong>${escapeHtml(p.pseudo)}</strong> ${
      p.is_organizer ? '<span class="small muted">(Orga)</span>' : ''
    } ${p.user_id === state.userId ? '<span class="small muted">• Vous</span>' : ''}`;

    const right = document.createElement('div');
    right.className = 'row-gap';

    const roleSpan = document.createElement('span');
    roleSpan.className = `role-badge role-${p.role}`;
    roleSpan.textContent = p.role;
    right.appendChild(roleSpan);

    if (me.is_organizer) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'btn btn-secondary btn-sm';
      toggleBtn.textContent = p.role === 'CHERCHEUR' ? '→ Fuyant' : '→ Chercheur';
      toggleBtn.onclick = async () => {
        toggleBtn.disabled = true;
        const nextRole = p.role === 'CHERCHEUR' ? 'FUYANT' : 'CHERCHEUR';
        const { error } = await supabase
          .from('players')
          .update({ role: nextRole })
          .eq('id', p.id);
        if (error) showAlert(error.message, 'danger');
      };
      right.appendChild(toggleBtn);
    }

    li.appendChild(left);
    li.appendChild(right);
    list.appendChild(li);
  });

  const hidersCount = state.players.filter((p) => p.role === 'FUYANT').length;
  const seekersCount = state.players.filter((p) => p.role === 'CHERCHEUR').length;
  const canStart = hidersCount >= 1 && seekersCount >= 1;

  $('lobbyOrganizerPanel').classList.toggle('hidden', !me.is_organizer);
  $('lobbyWaitPanel').classList.toggle('hidden', me.is_organizer);

  if (me.is_organizer) {
    $('btnStartGame').disabled = !canStart;
    $('lobbyStartHint').textContent = canStart
      ? `${seekersCount} chercheur(s) • ${hidersCount} fuyant(s) prêts.`
      : 'Attribuez au moins 1 FUYANT et 1 CHERCHEUR pour démarrer.';
  }
}

function renderActiveGame(me) {
  $('gameTitleHeader').textContent = state.game.name;
  $('playerPseudoHeader').textContent = me.pseudo;
  const badge = $('playerRoleBadge');
  badge.textContent = me.role;
  badge.className = `role-badge role-${me.role}`;

  $('tabManage').classList.toggle('hidden', !me.is_organizer);
  $('cluesCountBadge').textContent = String(state.clues.length);

  if (me.role === 'FUYANT') {
    $('pillCam').classList.remove('hidden');
    $('tabMain').textContent = 'Mon rôle';
  } else {
    $('pillCam').classList.add('hidden');
    $('tabMain').textContent = 'Carte';
  }

  switchGameTab(state.activeTab);
  renderCluesHistory();
  if (me.is_organizer) renderManageHiders();
  updateTimers();

  if (!state.tickInterval) {
    state.tickInterval = setInterval(updateTimers, 1000);
  }
}

function switchGameTab(tab) {
  const me = getMyPlayer();
  if (!me) return;
  if (tab === 'manage' && !me.is_organizer) tab = 'main';
  state.activeTab = tab;

  $('tabMain').classList.toggle('active', tab === 'main');
  $('tabClues').classList.toggle('active', tab === 'clues');
  $('tabManage').classList.toggle('active', tab === 'manage');

  $('panelHider').classList.toggle('hidden', !(tab === 'main' && me.role === 'FUYANT'));
  $('panelSeeker').classList.toggle('hidden', !(tab === 'main' && me.role === 'CHERCHEUR'));
  $('panelClues').classList.toggle('hidden', tab !== 'clues');
  $('panelManage').classList.toggle('hidden', tab !== 'manage');

  if (tab === 'main' && me.role === 'FUYANT') {
    $('hiderFoundBanner').classList.toggle('hidden', !me.is_found);
    $('btnTakePhoto').disabled = me.is_found;
    $('btnSendClue').disabled = me.is_found || !state.capturedBlob;
  }

  if (tab === 'main' && me.role === 'CHERCHEUR') {
    initMapIfNeeded();
    requestAnimationFrame(() => {
      state.map?.invalidateSize();
      updateSeekerMap();
    });
  }
}

let expirationCallInFlight = false;
function updateTimers() {
  if (!state.game || state.game.status !== 'ACTIVE') return;
  const now = serverNow();

  // Fin de partie
  if (state.game.ends_at) {
    const remainingGame = new Date(state.game.ends_at).getTime() - now;
    $('gameRemainingTimer').textContent = remainingGame > 0 ? formatMMSS(remainingGame) : '00:00';
    if (remainingGame <= 0 && !expirationCallInFlight) {
      expirationCallInFlight = true;
      supabase.rpc('finish_game_if_expired', { p_game_id: state.game.id }).finally(() => {
        expirationCallInFlight = false;
      });
    }
  }

  // Compte à rebours 4 min du FUYANT
  const me = getMyPlayer();
  if (me && me.role === 'FUYANT') {
    const myClues = state.clues.filter((c) => c.player_id === me.id);
    const lastClue = myClues[myClues.length - 1] || null;
    const baseIso = lastClue ? lastClue.created_at : state.game.started_at;
    const dueMs = new Date(baseIso).getTime() + CLUE_INTERVAL_MS;
    const diff = dueMs - now;

    const card = $('hiderCountdownCard');
    if (diff > 0) {
      card.classList.remove('overdue');
      $('hiderCountdownLabel').textContent = 'PROCHAIN INDICE DANS';
      $('hiderCountdown').textContent = formatMMSS(diff);
    } else {
      card.classList.add('overdue');
      $('hiderCountdownLabel').textContent = 'INDICE EN RETARD — ENVOYEZ VITE !';
      $('hiderCountdown').textContent = `+${formatMMSS(diff)}`;
    }

    $('hiderLastSentText').textContent = lastClue
      ? `Dernier indice envoyé à ${formatTime(lastClue.created_at)}`
      : 'Aucun indice envoyé depuis le début de la partie.';
  }

  // Rafraîchir les temps écoulés sur la carte Chercheur
  if (me && me.role === 'CHERCHEUR' && state.activeTab === 'main') {
    updateSeekerBadgesOnly();
  }
}

// ============================================================
// ÉCRAN FUYANT : CAMÉRA LIVE + GPS À LA DEMANDE + ENVOI
// ============================================================

function stopCameraStream() {
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  $('cameraVideo').srcObject = null;
  $('cameraStreamBox').classList.add('hidden');
}

function clearCapturedPhoto() {
  if (state.capturedPreviewUrl) {
    URL.revokeObjectURL(state.capturedPreviewUrl);
    state.capturedPreviewUrl = null;
  }
  state.capturedBlob = null;
  $('photoPreviewBox').classList.add('hidden');
  $('btnSendClue').disabled = true;
}

async function startCameraOrFallback() {
  $('hiderSendFeedback').classList.add('hidden');
  $('cameraFallbackNotice').classList.add('hidden');

  if (!navigator.mediaDevices?.getUserMedia) {
    $('cameraFallbackNotice').textContent =
      'Votre navigateur ne supporte pas la capture directe : ouverture de l’appareil photo système (la restriction galerie n’est pas garantie par ce navigateur).';
    $('cameraFallbackNotice').classList.remove('hidden');
    $('fallbackFileInput').click();
    return;
  }

  try {
    stopCameraStream();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false
    });
    state.cameraStream = stream;
    setCamPill('granted');
    const video = $('cameraVideo');
    video.srcObject = stream;
    $('cameraStreamBox').classList.remove('hidden');
    $('photoPreviewBox').classList.add('hidden');
  } catch (err) {
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
      setCamPill('denied');
      showHiderFeedback(
        'Caméra refusée. Autorisez la caméra dans les réglages de votre navigateur pour envoyer un indice.',
        'danger'
      );
      return;
    }
    $('cameraFallbackNotice').textContent =
      `Viseur direct indisponible (${err.message}). Utilisation de l’appareil photo système.`;
    $('cameraFallbackNotice').classList.remove('hidden');
    $('fallbackFileInput').click();
  }
}

function compressCanvasToBlob(sourceEl, width, height) {
  return new Promise((resolve, reject) => {
    const maxDim = 1280;
    const scale = Math.min(1, maxDim / Math.max(width, height));
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(sourceEl, 0, 0, w, h);
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Compression photo échouée.'))),
      'image/jpeg',
      0.78
    );
  });
}

function setCapturedPhoto(blob) {
  clearCapturedPhoto();
  state.capturedBlob = blob;
  state.capturedPreviewUrl = URL.createObjectURL(blob);
  $('photoPreviewImg').src = state.capturedPreviewUrl;
  $('photoPreviewBox').classList.remove('hidden');
  const me = getMyPlayer();
  $('btnSendClue').disabled = !me || me.is_found;
}

function showHiderFeedback(msg, type = 'ok') {
  const el = $('hiderSendFeedback');
  el.className = `banner banner-${type}`;
  el.textContent = msg;
  el.classList.remove('hidden');
}

function getFreshGpsPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('La géolocalisation n’est pas supportée sur cet appareil.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setGpsPill('granted');
        resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy_m: Math.round(pos.coords.accuracy || 0)
        });
      },
      (err) => {
        if (err.code === 1) {
          setGpsPill('denied');
          reject(new Error('Localisation refusée. Activez le GPS pour ce site dans les réglages et réessayez.'));
        } else if (err.code === 3) {
          reject(new Error('Délai GPS dépassé. Sortez légèrement à découvert et réessayez.'));
        } else {
          reject(new Error('Position GPS indisponible pour le moment. Réessayez.'));
        }
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
    );
  });
}

async function sendClue() {
  const me = getMyPlayer();
  if (!me || me.role !== 'FUYANT' || me.is_found) return;
  if (!state.capturedBlob) {
    showHiderFeedback('Prenez d’abord une photo avant d’envoyer votre indice.', 'warn');
    return;
  }
  if (!navigator.onLine) {
    showHiderFeedback('Vous êtes hors ligne. Reconnectez-vous puis réessayez.', 'danger');
    return;
  }

  const btn = $('btnSendClue');
  btn.disabled = true;
  btn.textContent = 'Acquisition GPS…';
  showHiderFeedback('Récupération de votre position GPS actuelle…', 'warn');

  let uploadedPath = null;
  try {
    const gps = await getFreshGpsPosition();
    btn.textContent = 'Envoi de la photo…';

    const fileId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    uploadedPath = `${state.game.id}/${state.userId}/${fileId}.jpg`;

    const { error: upErr } = await supabase.storage
      .from('clue-photos')
      .upload(uploadedPath, state.capturedBlob, {
        contentType: 'image/jpeg',
        upsert: false
      });

    if (upErr) {
      throw new Error(`Échec envoi photo : ${upErr.message}`);
    }

    btn.textContent = 'Confirmation serveur…';
    const { data: inserted, error: insErr } = await supabase
      .from('clues')
      .insert({
        game_id: state.game.id,
        player_id: me.id,
        user_id: state.userId,
        lat: gps.lat,
        lng: gps.lng,
        accuracy_m: gps.accuracy_m,
        photo_path: uploadedPath
      })
      .select()
      .single();

    if (insErr) {
      await supabase.storage.from('clue-photos').remove([uploadedPath]);
      throw new Error(`Échec enregistrement : ${insErr.message}`);
    }

    if (!state.clues.some((c) => c.id === inserted.id)) {
      state.clues.push(inserted);
    }
    clearCapturedPhoto();
    showHiderFeedback(
      `Indice #${inserted.clue_number} confirmé par le serveur à ${formatTime(inserted.created_at)} !`,
      'ok'
    );
    updateTimers();
  } catch (err) {
    showHiderFeedback(err.message || 'Erreur lors de l’envoi.', 'danger');
    btn.disabled = false;
  } finally {
    btn.textContent = '📍 ENVOYER MON INDICE';
  }
}

// ============================================================
// ÉCRAN CHERCHEUR : CARTE LEAFLET + OPENSTREETMAP
// ============================================================

function initMapIfNeeded() {
  if (state.map || typeof L === 'undefined') return;
  state.map = L.map('map', { zoomControl: true }).setView([46.603354, 1.888334], 5);

  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  }).addTo(state.map);
}

function getLatestClueByPlayer() {
  const map = new Map();
  state.clues.forEach((c) => {
    const prev = map.get(c.player_id);
    if (!prev || c.clue_number > prev.clue_number) {
      map.set(c.player_id, c);
    }
  });
  return map;
}

function isClueStale(clue) {
  if (!clue) return false;
  return serverNow() - new Date(clue.created_at).getTime() > STALE_CLUE_MS;
}

function updateSeekerMap() {
  if (!state.map) return;
  const hiders = state.players.filter((p) => p.role === 'FUYANT');
  const latestMap = getLatestClueByPlayer();
  const chipsRow = $('hiderChips');
  chipsRow.innerHTML = '';

  const bounds = [];

  hiders.forEach((h) => {
    const clue = latestMap.get(h.id);
    const stale = clue ? isClueStale(clue) : false;

    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `chip ${h.is_found ? 'found' : stale ? 'stale' : ''}`;
    chip.textContent = clue ? `${h.pseudo} (${formatElapsed(clue.created_at)})` : `${h.pseudo} (0 indice)`;
    chip.onclick = () => {
      state.selectedHiderId = h.id;
      if (clue) {
        state.map.setView([clue.lat, clue.lng], 17, { animate: true });
      }
      renderSelectedHiderCard(h, clue);
    };
    chipsRow.appendChild(chip);

    if (clue) {
      bounds.push([clue.lat, clue.lng]);
      const pinClass = h.is_found ? 'found' : stale ? 'stale' : '';
      const label = h.is_found
        ? `${escapeHtml(h.pseudo)} • Trouvé`
        : stale
          ? `${escapeHtml(h.pseudo)} • Ancienne (${formatElapsed(clue.created_at)})`
          : `${escapeHtml(h.pseudo)} • ${formatElapsed(clue.created_at)}`;

      const icon = L.divIcon({
        className: '',
        html: `<div class="hider-pin ${pinClass}">${label}</div>`,
        iconSize: null
      });

      const existing = state.hiderMarkers.get(h.id);
      if (existing) {
        existing.setLatLng([clue.lat, clue.lng]);
        existing.setIcon(icon);
      } else {
        const marker = L.marker([clue.lat, clue.lng], { icon }).addTo(state.map);
        marker.on('click', () => {
          state.selectedHiderId = h.id;
          renderSelectedHiderCard(h, latestMap.get(h.id));
        });
        state.hiderMarkers.set(h.id, marker);
      }
    }
  });

  if (state.selectedHiderId) {
    const selHider = hiders.find((h) => h.id === state.selectedHiderId);
    if (selHider) renderSelectedHiderCard(selHider, latestMap.get(selHider.id));
  }

  if (bounds.length > 0 && !state.map._hasAutoFitted) {
    state.map.fitBounds(bounds, { padding: [45, 45], maxZoom: 16 });
    state.map._hasAutoFitted = true;
  }
}

function updateSeekerBadgesOnly() {
  const hiders = state.players.filter((p) => p.role === 'FUYANT');
  const latestMap = getLatestClueByPlayer();
  hiders.forEach((h) => {
    const clue = latestMap.get(h.id);
    const marker = state.hiderMarkers.get(h.id);
    if (clue && marker) {
      const stale = isClueStale(clue);
      const pinClass = h.is_found ? 'found' : stale ? 'stale' : '';
      const label = h.is_found
        ? `${escapeHtml(h.pseudo)} • Trouvé`
        : stale
          ? `${escapeHtml(h.pseudo)} • Ancienne (${formatElapsed(clue.created_at)})`
          : `${escapeHtml(h.pseudo)} • ${formatElapsed(clue.created_at)}`;
      marker.setIcon(L.divIcon({ className: '', html: `<div class="hider-pin ${pinClass}">${label}</div>`, iconSize: null }));
    }
  });
}

function renderSelectedHiderCard(hider, clue) {
  const bar = $('selectedHiderBar');
  if (!clue) {
    bar.innerHTML = `<div class="row-between"><strong>${escapeHtml(hider.pseudo)}</strong><span class="small muted">Aucun indice envoyé</span></div>`;
    bar.classList.remove('hidden');
    return;
  }
  const stale = isClueStale(clue);
  const url = state.signedUrls.get(clue.photo_path) || '';
  bar.innerHTML = `
    <div class="row-between">
      <div>
        <strong>${escapeHtml(hider.pseudo)}</strong>
        ${stale && !hider.is_found ? '<span class="pill pill-warn">Ancienne position</span>' : ''}
        <div class="small muted">Indice #${clue.clue_number} • ${formatTime(clue.created_at)} (${formatElapsed(clue.created_at)})</div>
      </div>
      <button id="btnSeeHiderHistory" type="button" class="btn btn-secondary btn-sm">Historique</button>
    </div>
    ${url ? `<img id="selectedHiderThumb" src="${escapeHtml(url)}" alt="Dernier indice" style="width:100%;max-height:140px;object-fit:cover;border-radius:10px;margin-top:8px;cursor:pointer;" />` : ''}
  `;
  bar.classList.remove('hidden');

  $('btnSeeHiderHistory').onclick = () => {
    state.clueFilterPlayerId = hider.id;
    $('cluesFilterSelect').value = hider.id;
    switchGameTab('clues');
    renderCluesHistory();
  };

  const thumb = $('selectedHiderThumb');
  if (thumb) {
    thumb.onclick = () => openPhotoModal(url, `${hider.pseudo} — Indice #${clue.clue_number} (${formatTime(clue.created_at)})`);
  }
}

async function refreshSeekerOwnGps() {
  const btn = $('btnRefreshMyGps');
  btn.disabled = true;
  btn.textContent = 'Localisation…';
  try {
    const gps = await getFreshGpsPosition();
    initMapIfNeeded();
    if (!state.seekerMarker) {
      state.seekerMarker = L.circleMarker([gps.lat, gps.lng], {
        radius: 9,
        color: '#ffffff',
        weight: 3,
        fillColor: '#3b82f6',
        fillOpacity: 1
      })
        .addTo(state.map)
        .bindPopup('Votre position actuelle (Chercheur)');
    } else {
      state.seekerMarker.setLatLng([gps.lat, gps.lng]);
    }
    state.map.setView([gps.lat, gps.lng], 16, { animate: true });
    state.seekerMarker.openPopup();
  } catch (err) {
    showAlert(err.message, 'danger');
  } finally {
    btn.disabled = false;
    btn.textContent = '📍 Ma position';
  }
}

// ============================================================
// HISTORIQUE DES INDICES & GESTION ORGANISATEUR & FIN
// ============================================================

function renderCluesHistory() {
  const select = $('cluesFilterSelect');
  const hiders = state.players.filter((p) => p.role === 'FUYANT');
  const currentVal = state.clueFilterPlayerId;

  select.innerHTML = '<option value="ALL">Tous les fuyants</option>';
  hiders.forEach((h) => {
    const opt = document.createElement('option');
    opt.value = h.id;
    opt.textContent = h.pseudo;
    select.appendChild(opt);
  });
  select.value = hiders.some((h) => h.id === currentVal) ? currentVal : 'ALL';

  const list = $('cluesList');
  list.innerHTML = '';

  const filtered = state.clues
    .filter((c) => select.value === 'ALL' || c.player_id === select.value)
    .slice()
    .reverse(); // Plus récent en haut tout en conservant le numéro chronologique

  if (filtered.length === 0) {
    list.innerHTML = '<div class="card muted center">Aucun indice enregistré pour le moment.</div>';
    return;
  }

  const playerMap = new Map(state.players.map((p) => [p.id, p]));
  const me = getMyPlayer();

  filtered.forEach((c) => {
    const owner = playerMap.get(c.player_id);
    const pseudo = owner ? owner.pseudo : 'Fuyant';
    const url = state.signedUrls.get(c.photo_path) || '';
    const card = document.createElement('article');
    card.className = 'clue-card';

    card.innerHTML = `
      ${url ? `<img src="${escapeHtml(url)}" alt="Photo indice ${c.clue_number}" loading="lazy" />` : '<div class="clue-body muted">Photo en chargement…</div>'}
      <div class="clue-body">
        <div class="row-between">
          <strong>Indice #${c.clue_number} • ${escapeHtml(pseudo)}</strong>
          <span class="small muted">${formatDateTime(c.created_at)}</span>
        </div>
        <div class="small muted">
          Coordonnées : ${c.lat.toFixed(5)}, ${c.lng.toFixed(5)} ${c.accuracy_m ? `(±${c.accuracy_m} m)` : ''}
        </div>
        ${
          me?.role === 'CHERCHEUR' && state.game.status === 'ACTIVE'
            ? '<button type="button" class="btn btn-secondary btn-sm btn-center-clue">Centrer sur la carte</button>'
            : ''
        }
      </div>
    `;

    const img = card.querySelector('img');
    if (img) {
      img.onclick = () => openPhotoModal(url, `${pseudo} — Indice #${c.clue_number} (${formatDateTime(c.created_at)})`);
    }

    const centerBtn = card.querySelector('.btn-center-clue');
    if (centerBtn) {
      centerBtn.onclick = () => {
        switchGameTab('main');
        requestAnimationFrame(() => {
          initMapIfNeeded();
          state.map.setView([c.lat, c.lng], 17, { animate: true });
          if (state.tempClueMarker) state.map.removeLayer(state.tempClueMarker);
          state.tempClueMarker = L.circleMarker([c.lat, c.lng], {
            radius: 10,
            color: '#f59e0b',
            fillColor: '#f59e0b',
            fillOpacity: 0.45
          })
            .addTo(state.map)
            .bindPopup(`Indice #${c.clue_number} • ${escapeHtml(pseudo)} • ${formatTime(c.created_at)}`)
            .openPopup();
        });
      };
    }

    list.appendChild(card);
  });
}

function renderManageHiders() {
  const list = $('manageHidersList');
  list.innerHTML = '';
  const hiders = state.players.filter((p) => p.role === 'FUYANT');

  hiders.forEach((h) => {
    const li = document.createElement('li');
    li.className = 'player-item';
    li.innerHTML = `<div><strong>${escapeHtml(h.pseudo)}</strong><div class="small muted">${
      h.is_found ? `Trouvé à ${formatTime(h.found_at)}` : 'Toujours caché'
    }</div></div>`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn btn-sm ${h.is_found ? 'btn-secondary' : 'btn-danger'}`;
    btn.textContent = h.is_found ? 'Annuler' : 'Déclarer trouvé';
    btn.onclick = async () => {
      btn.disabled = true;
      const { error } = await supabase.rpc('mark_player_found', {
        p_player_id: h.id,
        p_found: !h.is_found
      });
      if (error) showAlert(error.message, 'danger');
    };
    li.appendChild(btn);
    list.appendChild(li);
  });
}

function renderEnded(me) {
  const g = state.game;
  const winnerMap = {
    CHERCHEURS: 'Victoire des CHERCHEURS !',
    FUYANTS: 'Victoire des FUYANTS !',
    ARRETEE: 'Partie arrêtée'
  };
  $('endWinnerTitle').textContent = winnerMap[g.winner_team] || 'Partie terminée';
  $('endReasonText').textContent = g.end_reason || '';

  if (g.started_at && g.ended_at) {
    const mins = Math.max(1, Math.round((new Date(g.ended_at) - new Date(g.started_at)) / 60000));
    $('endDurationText').textContent = `${mins} min`;
  } else {
    $('endDurationText').textContent = `${g.duration_minutes} min`;
  }
  $('endCluesText').textContent = String(state.clues.length);

  const list = $('endPlayersList');
  list.innerHTML = '';
  state.players.forEach((p) => {
    const li = document.createElement('li');
    li.className = 'player-item';
    const statusText =
      p.role === 'FUYANT'
        ? p.is_found
          ? `Trouvé (${formatTime(p.found_at)})`
          : 'Non trouvé'
        : 'Chercheur';
    li.innerHTML = `<span><strong>${escapeHtml(p.pseudo)}</strong> <span class="role-badge role-${p.role}">${p.role}</span></span><span class="small muted">${statusText}</span>`;
    list.appendChild(li);
  });

  $('btnDeleteGame').classList.toggle('hidden', !me.is_organizer);
}

function openPhotoModal(url, caption) {
  $('modalImg').src = url;
  $('modalCaption').textContent = caption;
  $('photoModal').classList.remove('hidden');
}

// ============================================================
// ÉVÉNEMENTS ET DÉMARRAGE
// ============================================================

function checkResumeBanner() {
  const saved = localStorage.getItem(STORAGE_GAME_KEY);
  $('resumeBox').classList.toggle('hidden', !saved);
}

async function openGameById(gameId) {
  await ensureAnonAuth();
  await syncServerTime();
  await loadGameData(gameId);
  subscribeRealtime(gameId);
}

function bindEvents() {
  window.addEventListener('online', updateConnectionPill);
  window.addEventListener('offline', updateConnectionPill);

  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible' && state.gameId && supabase) {
      await syncServerTime();
      try {
        await loadGameData(state.gameId);
      } catch (err) {
        cleanupActiveGame(err.message);
      }
    }
  });

  $('btnGoCreate').onclick = () => showView('viewCreate');
  $('btnGoJoin').onclick = () => showView('viewJoin');
  document.querySelectorAll('[data-back="home"]').forEach((b) => {
    b.onclick = () => showView('viewHome');
  });

  $('btnResumeGame').onclick = async () => {
    const savedId = localStorage.getItem(STORAGE_GAME_KEY);
    if (!savedId) return;
    try {
      showAlert('');
      await openGameById(savedId);
    } catch (err) {
      cleanupActiveGame(err.message);
    }
  };

  $('formCreate').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('btnCreateSubmit');
    btn.disabled = true;
    try {
      showAlert('');
      await ensureAnonAuth();
      const { data, error } = await supabase.rpc('create_game', {
        p_name: $('createName').value,
        p_pseudo: $('createPseudo').value,
        p_duration_minutes: Number($('createDuration').value)
      });
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      await openGameById(row.game_id);
    } catch (err) {
      showAlert(err.message, 'danger');
    } finally {
      btn.disabled = false;
    }
  };

  $('formJoin').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('btnJoinSubmit');
    btn.disabled = true;
    try {
      showAlert('');
      await ensureAnonAuth();
      const { data, error } = await supabase.rpc('join_game_by_code', {
        p_code: $('joinCode').value,
        p_pseudo: $('joinPseudo').value
      });
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      await openGameById(row.game_id);
    } catch (err) {
      showAlert(err.message, 'danger');
    } finally {
      btn.disabled = false;
    }
  };

  $('btnCopyCode').onclick = async () => {
    if (!state.game) return;
    await navigator.clipboard?.writeText(state.game.code);
    showAlert(`Code ${state.game.code} copié !`, 'ok');
    setTimeout(() => showAlert(''), 2500);
  };

  $('btnShareCode').onclick = async () => {
    if (!state.game) return;
    const shareUrl = `${location.origin}${location.pathname}?code=${state.game.code}`;
    if (navigator.share) {
      try {
        await navigator.share({
          title: 'HIDE & SEEK IRL',
          text: `Rejoins ma partie privée "${state.game.name}" avec le code ${state.game.code}`,
          url: shareUrl
        });
        return;
      } catch { /* Annulé par l'utilisateur */ }
    }
    await navigator.clipboard?.writeText(shareUrl);
    showAlert('Lien d’invitation copié !', 'ok');
    setTimeout(() => showAlert(''), 2500);
  };

  $('btnStartGame').onclick = async () => {
    $('btnStartGame').disabled = true;
    const { error } = await supabase.rpc('start_game', { p_game_id: state.game.id });
    if (error) {
      showAlert(error.message, 'danger');
      $('btnStartGame').disabled = false;
    }
  };

  $('btnLeaveLobby').onclick = () => cleanupActiveGame();

  $('tabMain').onclick = () => switchGameTab('main');
  $('tabClues').onclick = () => switchGameTab('clues');
  $('tabManage').onclick = () => switchGameTab('manage');

  // Caméra FUYANT
  $('btnTakePhoto').onclick = startCameraOrFallback;
  $('btnCancelCamera').onclick = stopCameraStream;
  $('btnRetakePhoto').onclick = () => {
    clearCapturedPhoto();
    startCameraOrFallback();
  };

  $('btnSnapPhoto').onclick = async () => {
    const video = $('cameraVideo');
    if (!video.videoWidth) return;
    const blob = await compressCanvasToBlob(video, video.videoWidth, video.videoHeight);
    stopCameraStream();
    setCapturedPhoto(blob);
  };

  $('fallbackFileInput').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const img = new Image();
    const objUrl = URL.createObjectURL(file);
    img.onload = async () => {
      try {
        const blob = await compressCanvasToBlob(img, img.naturalWidth, img.naturalHeight);
        setCapturedPhoto(blob);
      } finally {
        URL.revokeObjectURL(objUrl);
        e.target.value = '';
      }
    };
    img.src = objUrl;
  };

  $('btnSendClue').onclick = sendClue;
  $('btnRefreshMyGps').onclick = refreshSeekerOwnGps;

  $('cluesFilterSelect').onchange = (e) => {
    state.clueFilterPlayerId = e.target.value;
    renderCluesHistory();
  };

  $('btnStopGame').onclick = async () => {
    if (!confirm('Voulez-vous vraiment terminer la partie pour tous les joueurs ?')) return;
    const { error } = await supabase.rpc('stop_game', { p_game_id: state.game.id });
    if (error) showAlert(error.message, 'danger');
  };

  $('btnViewFinalClues').onclick = () => {
    showView('viewGame');
    state.activeTab = 'clues';
    $('tabMain').classList.add('hidden');
    $('tabManage').classList.add('hidden');
    switchGameTab('clues');
    renderCluesHistory();
  };

  $('btnDeleteGame').onclick = async () => {
    if (!confirm('Supprimer définitivement cette partie et toutes ses photos ?')) return;
    try {
      const { data: pathsData } = await supabase
        .from('clues')
        .select('photo_path')
        .eq('game_id', state.game.id);
      const paths = (pathsData || []).map((r) => r.photo_path).filter(Boolean);
      if (paths.length > 0) {
        await supabase.storage.from('clue-photos').remove(paths);
      }
      const { error } = await supabase.from('games').delete().eq('id', state.game.id);
      if (error) throw error;
      cleanupActiveGame('Partie et photos supprimées.');
    } catch (err) {
      showAlert(err.message, 'danger');
    }
  };

  $('btnBackHomeFromEnd').onclick = () => cleanupActiveGame();
  $('btnCloseModal').onclick = () => $('photoModal').classList.add('hidden');
  $('photoModal').onclick = (e) => {
    if (e.target === $('photoModal')) $('photoModal').classList.add('hidden');
  };
}

function initApp() {
  updateConnectionPill();
  initPermissionIndicators();
  bindEvents();
  checkResumeBanner();

  if (!isConfigured) {
    showAlert(
      'Configuration requise : renseignez SUPABASE_URL et SUPABASE_ANON_KEY dans config.js.',
      'danger'
    );
  }

  // Pré-remplir le code si ouvert via lien partagé ?code=XXXXXXXX
  const urlCode = new URLSearchParams(location.search).get('code');
  if (urlCode) {
    $('joinCode').value = urlCode.toUpperCase();
    showView('viewJoin');
  } else {
    showView('viewHome');
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

initApp();
