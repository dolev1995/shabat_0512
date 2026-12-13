/*
 * Shabbat Settings Sync v1
 * Syncs Shabbat location/time settings and reminder definitions through
 * public.user_settings. Personal tasks and family data are handled elsewhere.
 *
 * Safety:
 * - Only authenticated users can sync.
 * - RLS remains the authority: each user can access only their own row.
 * - A blank cloud row never overwrites an explicitly saved local setting.
 * - Local values are backed up before cloud values are applied.
 * - Guest changes that conflict with non-empty cloud settings require a choice.
 */
(function () {
  'use strict';

  if (window.ShabbatSettingsSync) return;

  var TABLE = 'user_settings';
  var SETTINGS_KEY = 'shabbat_set_v1';
  var REMINDERS_KEY = 'shabbat_rem_v1';
  var SETTINGS_OWNER_KEY = 'shabbat_settings_owner_v1';
  var SETTINGS_GUEST_DIRTY_KEY = 'shabbat_settings_guest_dirty_v1';
  var PENDING_PREFIX = 'shabbat_settings_pending_v1_';
  var BACKUP_PREFIX = 'shabbat_settings_backup_v1_';
  var PERSONAL_OWNER_KEY = 'shabbat_personal_owner_v1';
  var DEBOUNCE_MS = 900;

  var client = null;
  var activeUserId = null;
  var attached = false;
  var ready = false;
  var busy = false;
  var suppressEvents = false;
  var revision = 0;
  var debounceTimer = null;
  var cloudRow = null;
  var statusElement = null;
  var conflictRow = null;

  function storageGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  function storageSet(key, value) {
    try {
      suppressEvents = true;
      localStorage.setItem(key, String(value));
      return true;
    } catch (e) {
      return false;
    } finally {
      suppressEvents = false;
    }
  }

  function pendingKey(userId) { return PENDING_PREFIX + userId; }
  function backupKey(userId) { return BACKUP_PREFIX + userId; }

  function setStatus(message, isError) {
    if (!statusElement) {
      var account = document.getElementById('acct');
      if (!account) return;
      statusElement = document.createElement('p');
      statusElement.id = 'personalSettingsSyncStatus';
      statusElement.className = 'rn';
      statusElement.setAttribute('role', 'status');
      account.appendChild(statusElement);
    }
    statusElement.textContent = message;
    statusElement.style.color = isError ? '#b3402a' : 'var(--mut)';
  }

  function parseObject(raw, label) {
    if (raw === null) return null;
    var value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('invalid-' + label);
    }
    return value;
  }

  function parseArray(raw, label) {
    if (raw === null) return null;
    var value = JSON.parse(raw);
    if (!Array.isArray(value)) throw new Error('invalid-' + label);
    return value;
  }

  function readLocal() {
    var settingsRaw = storageGet(SETTINGS_KEY);
    var remindersRaw = storageGet(REMINDERS_KEY);
    return {
      settings: parseObject(settingsRaw, 'local-settings'),
      reminders: parseArray(remindersRaw, 'local-reminders'),
      settingsRaw: settingsRaw,
      remindersRaw: remindersRaw,
      hasLocal: settingsRaw !== null || remindersRaw !== null
    };
  }

  function validOffset(value) {
    if (value === null || value === undefined || value === '') return null;
    var n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= 180 ? n : null;
  }

  function normalizeTime(value) {
    if (typeof value !== 'string') return null;
    var match = value.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
    if (!match) return null;
    var h = Number(match[1]), m = Number(match[2]);
    if (h > 23 || m > 59) return null;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':00';
  }

  function timeForInput(value) {
    var normalized = normalizeTime(value);
    return normalized ? normalized.slice(0, 5) : '';
  }

  function findCityByName(name) {
    if (!name || !window.CITIES) return null;
    var keys = Object.keys(window.CITIES);
    for (var i = 0; i < keys.length; i++) {
      var city = window.CITIES[keys[i]];
      if (city && city[0] === name) return { key: keys[i], city: city };
    }
    return null;
  }

  function hasCloudSettings(row) {
    if (!row) return false;
    var prefs = row.preferences && typeof row.preferences === 'object' ? row.preferences : {};
    return !!(
      row.location_name || row.latitude !== null && row.latitude !== undefined ||
      row.longitude !== null && row.longitude !== undefined || row.manual_candle_time ||
      Number(row.candle_offset_minutes) !== 20 ||
      Object.prototype.hasOwnProperty.call(prefs, 'shabbat_parsha_override') ||
      Array.isArray(prefs.shabbat_reminders)
    );
  }

  function backupLocal(userId) {
    var key = backupKey(userId);
    if (storageGet(key) !== null) return;
    var local;
    try { local = readLocal(); }
    catch (e) {
      console.warn('[ShabbatSettingsSync] local backup could not be parsed', e);
      return;
    }
    if (!local.hasLocal) return;
    storageSet(key, JSON.stringify({
      saved_at: new Date().toISOString(),
      settings: local.settings,
      reminders: local.reminders
    }));
  }

  function buildRecord(userId) {
    var local = readLocal();
    var st = local.settings || {};
    var base = cloudRow || {};
    var prefs = base.preferences && typeof base.preferences === 'object'
      ? Object.assign({}, base.preferences) : {};

    var locationName = base.location_name || null;
    var latitude = base.latitude == null ? null : base.latitude;
    var longitude = base.longitude == null ? null : base.longitude;
    var manualTime = base.manual_candle_time || null;
    var offset = validOffset(base.candle_offset_minutes);
    if (offset === null) offset = 20;

    if (local.settings && Object.prototype.hasOwnProperty.call(st, 'city')) {
      var cityInfo = window.CITIES && window.CITIES[st.city];
      if (cityInfo) {
        locationName = cityInfo[0];
        latitude = cityInfo[1];
        longitude = cityInfo[2];
        manualTime = null;
        var localOffset = validOffset(st.mn);
        offset = localOffset === null ? Number(cityInfo[3]) : localOffset;
      } else {
        locationName = st.locationName || null;
        latitude = null;
        longitude = null;
        manualTime = normalizeTime(st.c);
        var customOffset = validOffset(st.mn);
        if (customOffset !== null) offset = customOffset;
      }
    }

    if (local.settings && Object.prototype.hasOwnProperty.call(st, 'pm')) {
      prefs.shabbat_parsha_override = st.pm || null;
    }

    if (local.reminders !== null) {
      prefs.shabbat_reminders = local.reminders;
    }

    return {
      user_id: userId,
      location_name: locationName,
      latitude: latitude,
      longitude: longitude,
      candle_offset_minutes: offset,
      manual_candle_time: manualTime,
      timezone: base.timezone || 'Asia/Jerusalem',
      preferences: prefs
    };
  }

  function updateSettingsUI(row, prefs) {
    var locationName = row.location_name || '';
    var cityMatch = findCityByName(locationName);
    var manualTime = timeForInput(row.manual_candle_time);
    var offset = validOffset(row.candle_offset_minutes);
    if (offset === null) offset = 20;

    if (cityMatch) {
      window.CITY = cityMatch.key;
      window.MN = offset;
    } else if (locationName || manualTime) {
      window.CITY = 'custom';
      window.MN = offset;
      if (manualTime) window.CANDLE = manualTime;
    }

    if (Object.prototype.hasOwnProperty.call(prefs, 'shabbat_parsha_override')) {
      window.PMAN = prefs.shabbat_parsha_override || '';
    }

    var current = {};
    try { current = parseObject(storageGet(SETTINGS_KEY), 'local-settings') || {}; }
    catch (e) { current = {}; }

    if (cityMatch) {
      current.city = cityMatch.key;
      current.mn = offset;
      current.c = '';
      delete current.locationName;
    } else if (locationName || manualTime) {
      current.city = 'custom';
      current.mn = offset;
      current.c = manualTime || current.c || '';
      current.locationName = locationName || '';
    }
    if (Object.prototype.hasOwnProperty.call(prefs, 'shabbat_parsha_override')) {
      current.pm = prefs.shabbat_parsha_override || '';
    }

    if (Object.keys(current).length) {
      storageSet(SETTINGS_KEY, JSON.stringify(current));
    }

    if (Array.isArray(prefs.shabbat_reminders)) {
      window.REM = prefs.shabbat_reminders.slice();
      storageSet(REMINDERS_KEY, JSON.stringify(window.REM));
    }

    var cityInput = document.getElementById('sct');
    var offsetInput = document.getElementById('smn');
    var manualInput = document.getElementById('sc');
    var parshaInput = document.getElementById('sp');
    if (cityInput && (cityMatch || locationName || manualTime)) cityInput.value = locationName;
    var hasCloudLocation = !!(locationName || manualTime || row.latitude != null || row.longitude != null);
    if (offsetInput && hasCloudLocation) offsetInput.value = String(offset);
    if (manualInput && manualTime) manualInput.value = manualTime;
    if (parshaInput && Object.prototype.hasOwnProperty.call(prefs, 'shabbat_parsha_override')) {
      parshaInput.value = window.PMAN || (typeof window.autoParsha === 'function' ? window.autoParsha() : '');
    }

    try { if (typeof window.cityUI === 'function') window.cityUI(); } catch (e) {}
    try { if (typeof window.setup === 'function') window.setup(); } catch (e) {}
    try { if (typeof window.tick === 'function') window.tick(); } catch (e) {}
    try { if (typeof window.renderRem === 'function') window.renderRem(); } catch (e) {}
  }

  function scheduleUpload() {
    if (!activeUserId || !ready) return;
    storageSet(pendingKey(activeUserId), '1');
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () { uploadLocal(false); }, DEBOUNCE_MS);
  }

  function onLocalChange(key) {
    if (suppressEvents) return;
    if (key !== SETTINGS_KEY && key !== REMINDERS_KEY) return;
    revision++;
    if (activeUserId && ready) scheduleUpload();
    else storageSet(SETTINGS_GUEST_DIRTY_KEY, '1');
  }

  /* Chain after the personal-sync observer, if it is already installed. */
  try {
    var previousSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      var result = previousSetItem.apply(this, arguments);
      if (this === localStorage) onLocalChange(String(key));
      return result;
    };
  } catch (e) {
    console.warn('[ShabbatSettingsSync] could not observe local setting changes', e);
  }

  function uploadLocal(force) {
    if (!client || !activeUserId || busy || (!ready && !force)) return Promise.resolve(false);
    var userId = activeUserId;
    var revisionAtStart = revision;
    var record;
    try { record = buildRecord(userId); }
    catch (e) {
      setStatus('לא ניתן לקרוא את ההגדרות או התזכורות המקומיות.', true);
      return Promise.resolve(false);
    }

    busy = true;
    setStatus('מסנכרן הגדרות שבת ותזכורות...', false);
    return client.from(TABLE).upsert(record, { onConflict: 'user_id' }).then(function (result) {
      if (result.error) throw result.error;
      cloudRow = record;
      storageSet(SETTINGS_OWNER_KEY, userId);
      storageSet(PERSONAL_OWNER_KEY, userId);
      storageRemove(SETTINGS_GUEST_DIRTY_KEY);
      if (revision === revisionAtStart) storageRemove(pendingKey(userId));
      else storageSet(pendingKey(userId), '1');
      ready = true;
      setStatus('הגדרות השבת והתזכורות מסונכרנות לענן.');
      if (revision !== revisionAtStart) scheduleUpload();
      return true;
    }).catch(function (error) {
      console.error('[ShabbatSettingsSync] upload failed', error);
      storageSet(pendingKey(userId), '1');
      setStatus('סנכרון ההגדרות נכשל. הנתונים נשארו במכשיר וינוסה שוב.', true);
      return false;
    }).finally(function () {
      busy = false;
    });
  }

  function applyCloudRow(row) {
    if (!row) return false;
    var prefs = row.preferences && typeof row.preferences === 'object' ? row.preferences : {};
    backupLocal(activeUserId);
    updateSettingsUI(row, prefs);
    cloudRow = row;
    storageSet(SETTINGS_OWNER_KEY, activeUserId);
    storageSet(PERSONAL_OWNER_KEY, activeUserId);
    storageRemove(SETTINGS_GUEST_DIRTY_KEY);
    storageRemove(pendingKey(activeUserId));
    ready = true;
    setStatus('הגדרות השבת והתזכורות נטענו מהענן.');
    return true;
  }

  function showConflict(row) {
    conflictRow = row;
    ready = false;
    setStatus('נמצאו הגדרות שונות במכשיר ובענן. לא שיניתי דבר. בחר איזו גרסה לשמור.', true);
    if (!statusElement) return;

    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:10px';

    var cloudButton = document.createElement('button');
    cloudButton.type = 'button';
    cloudButton.className = 'ghost';
    cloudButton.textContent = 'להשתמש בהגדרות שבענן';
    cloudButton.addEventListener('click', function () {
      if (!conflictRow) return;
      var selected = conflictRow;
      conflictRow = null;
      actions.remove();
      applyCloudRow(selected);
    });

    var localButton = document.createElement('button');
    localButton.type = 'button';
    localButton.className = 'pbtn';
    localButton.textContent = 'להעלות את ההגדרות מהמכשיר לענן';
    localButton.addEventListener('click', function () {
      conflictRow = null;
      actions.remove();
      ready = true;
      storageSet(pendingKey(activeUserId), '1');
      uploadLocal(true);
    });

    actions.appendChild(cloudButton);
    actions.appendChild(localButton);
    statusElement.appendChild(actions);
  }

  function initializeUser(userId) {
    if (!client || !userId) return Promise.resolve(false);
    var personalOwner = storageGet(PERSONAL_OWNER_KEY);
    var settingsOwner = storageGet(SETTINGS_OWNER_KEY);
    if ((personalOwner && personalOwner !== userId) || (settingsOwner && settingsOwner !== userId)) {
      ready = false;
      setStatus('ההגדרות המקומיות משויכות לחשבון אחר. הסנכרון נעצר כדי למנוע ערבוב בין משתמשים.', true);
      return Promise.resolve(false);
    }

    setStatus('בודק הגדרות שבת ותזכורות בענן...');
    return client.from(TABLE)
      .select('user_id,location_name,latitude,longitude,candle_offset_minutes,manual_candle_time,timezone,preferences,updated_at')
      .eq('user_id', userId)
      .maybeSingle()
      .then(function (result) {
        if (activeUserId !== userId) return false;
        if (result.error) throw result.error;

        cloudRow = result.data;
        var local = readLocal();
        var pending = storageGet(pendingKey(userId)) === '1';
        var guestDirty = storageGet(SETTINGS_GUEST_DIRTY_KEY) === '1';
        var cloudHas = hasCloudSettings(cloudRow);

        if (pending || (settingsOwner === userId && guestDirty)) {
          ready = true;
          return uploadLocal(true);
        }
        if (cloudHas && settingsOwner !== userId && (guestDirty || local.hasLocal)) {
          backupLocal(userId);
          showConflict(cloudRow);
          return false;
        }
        if (!cloudHas && local.hasLocal) {
          ready = true;
          return uploadLocal(true);
        }
        if (cloudHas) return applyCloudRow(cloudRow);

        ready = true;
        setStatus('אין עדיין הגדרות אישיות שמורות בענן. הן יסתנכרנו לאחר שמירה.');
        return true;
      })
      .catch(function (error) {
        console.error('[ShabbatSettingsSync] initialization failed', error);
        setStatus('לא הצלחתי לטעון או לסנכרן את ההגדרות. הנתונים המקומיים לא שונו.', true);
        return false;
      });
  }

  function handleSession(session) {
    var nextUserId = session && session.user ? session.user.id : null;
    if (nextUserId === activeUserId) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    activeUserId = nextUserId;
    ready = false;
    cloudRow = null;
    conflictRow = null;

    if (!nextUserId) {
      setStatus('התחבר לחשבון כדי לסנכרן הגדרות שבת ותזכורות.');
      return;
    }
    initializeUser(nextUserId);
  }

  function attach() {
    if (attached) return;
    var cloud = window.ShabbatCloud;
    if (!cloud || !cloud.client || !cloud.client.auth) return;
    attached = true;
    client = cloud.client;

    client.auth.onAuthStateChange(function (event, session) {
      setTimeout(function () { handleSession(session); }, 0);
    });
    client.auth.getSession().then(function (result) {
      if (result.error) throw result.error;
      handleSession(result.data && result.data.session);
    }).catch(function (error) {
      console.error('[ShabbatSettingsSync] session check failed', error);
      setStatus('לא הצלחתי לבדוק את מצב ההתחברות לצורך סנכרון הגדרות.', true);
    });
  }

  window.addEventListener('online', function () {
    if (activeUserId && storageGet(pendingKey(activeUserId)) === '1') uploadLocal(true);
  });
  window.addEventListener('shabbatcloud', attach);
  document.addEventListener('shabbatcloud', attach);
  attach();

  var attempts = 0;
  var attachTimer = setInterval(function () {
    attempts++;
    attach();
    if (attached || attempts >= 60) clearInterval(attachTimer);
  }, 500);

  window.ShabbatSettingsSync = {
    state: function () {
      return {
        userId: activeUserId,
        ready: ready,
        syncing: busy,
        pending: activeUserId ? storageGet(pendingKey(activeUserId)) === '1' : storageGet(SETTINGS_GUEST_DIRTY_KEY) === '1'
      };
    },
    syncNow: function () { return uploadLocal(true); }
  };
})();
