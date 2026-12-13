/*
 * Shabbat Personal Sync v1
 * Syncs personal tasks and shopping items for the authenticated user.
 * Family tasks are intentionally not part of this module.
 *
 * Safety rules:
 * - First login with no cloud row: upload the existing local snapshot.
 * - A new device with an existing cloud row: keep a local backup, then download cloud data.
 * - Pending local changes for this same account: upload them before downloading.
 * - If this browser was previously linked to another account, pause instead of mixing data.
 * - If guest changes conflict with an existing cloud row, ask the user to choose.
 */
(function () {
  'use strict';

  if (window.ShabbatPersonalSync) return;

  var TABLE = 'user_personal_data';
  var TASKS_KEY = 'shabbat_tasks_v2';
  var SHOP_KEY = 'shabbat_shop_v1';
  var WEEK_KEY = 'shabbat_week_v1';
  var OWNER_KEY = 'shabbat_personal_owner_v1';
  var GUEST_DIRTY_KEY = 'shabbat_personal_guest_dirty_v1';
  var PENDING_PREFIX = 'shabbat_personal_pending_v1_';
  var BACKUP_PREFIX = 'shabbat_personal_pre_cloud_backup_v1_';
  var DEBOUNCE_MS = 900;

  var client = null;
  var activeUserId = null;
  var attached = false;
  var ready = false;
  var busy = false;
  var suppressStorageEvents = false;
  var localRevision = 0;
  var debounceTimer = null;
  var retryTimer = null;
  var conflictRow = null;
  var statusElement = null;
  var nativeSetItem = Storage.prototype.setItem;
  var nativeRemoveItem = Storage.prototype.removeItem;

  function storageGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  function storageSet(key, value) {
    try { nativeSetItem.call(localStorage, key, String(value)); return true; }
    catch (e) { return false; }
  }

  function storageRemove(key) {
    try { nativeRemoveItem.call(localStorage, key); } catch (e) {}
  }

  function pendingKey(userId) { return PENDING_PREFIX + userId; }
  function backupKey(userId) { return BACKUP_PREFIX + userId; }

  function setStatus(message, isError) {
    if (!statusElement) {
      var account = document.getElementById('acct');
      if (!account) return;
      statusElement = document.createElement('p');
      statusElement.id = 'personalSyncStatus';
      statusElement.className = 'rn';
      statusElement.setAttribute('role', 'status');
      account.appendChild(statusElement);
    }
    statusElement.textContent = message;
    statusElement.style.color = isError ? '#b3402a' : 'var(--mut)';
  }

  function getCurrentWeekKey() {
    if (typeof window.wkKey === 'function') return window.wkKey();
    throw new Error('week-key-unavailable');
  }

  function parseArray(key) {
    var raw = storageGet(key);
    if (raw === null) return [];
    var value = JSON.parse(raw);
    if (!Array.isArray(value)) throw new Error('invalid-local-data-' + key);
    return value;
  }

  function readLocalSnapshot() {
    return {
      personal_tasks: parseArray(TASKS_KEY),
      shopping_items: parseArray(SHOP_KEY)
    };
  }

  function backupLocalSnapshot(userId) {
    var key = backupKey(userId);
    if (storageGet(key) !== null) return;
    try {
      storageSet(key, JSON.stringify({
        saved_at: new Date().toISOString(),
        shabbat_week_key: getCurrentWeekKey(),
        personal_tasks: parseArray(TASKS_KEY),
        shopping_items: parseArray(SHOP_KEY)
      }));
    } catch (e) {
      console.warn('[ShabbatPersonalSync] local backup failed', e);
    }
  }

  function writeLocalSnapshot(data, weekKey) {
    if (!data || !Array.isArray(data.personal_tasks) || !Array.isArray(data.shopping_items)) {
      throw new Error('invalid-cloud-data');
    }
    
    // Update the app's in-memory data before rendering.
    window.TASKS = data.personal_tasks.map(function (task) {
      return Array.isArray(task) ? task.slice() : task;
    });

    window.SHOP = data.shopping_items.map(function (item) {
      return Array.isArray(item) ? item.slice() : item;
    });

    suppressStorageEvents = true;
    try {
      storageSet(TASKS_KEY, JSON.stringify(data.personal_tasks));
      storageSet(SHOP_KEY, JSON.stringify(data.shopping_items));
      storageSet(WEEK_KEY, weekKey);
      try { if (typeof window.render === 'function') window.render(); } catch (e) {}
      try { if (typeof window.renderShop === 'function') window.renderShop(); } catch (e) {}
    } finally {
      suppressStorageEvents = false;
    }
  }

  function rollForward(data, oldWeek, newWeek) {
    var tasks = data.personal_tasks.map(function (task) {
      return Array.isArray(task) ? task.slice() : task;
    });
    var shopping = data.shopping_items.map(function (item) {
      return Array.isArray(item) ? item.slice() : item;
    });

    if (oldWeek !== newWeek) {
      tasks = tasks.filter(function (task) {
        return !(Array.isArray(task) && task[3] === 0 && task[1] && !task[4]);
      });
      tasks.forEach(function (task) {
        if (Array.isArray(task)) task[1] = 0;
      });
      shopping = shopping.filter(function (item) {
        return !(Array.isArray(item) && item[1]);
      });
    }

    return { personal_tasks: tasks, shopping_items: shopping };
  }

  function scheduleUpload() {
    if (!activeUserId || !ready) return;
    storageSet(pendingKey(activeUserId), '1');
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () { uploadLocalSnapshot(false); }, DEBOUNCE_MS);
  }

  function onLocalStorageChange(key) {
    if (suppressStorageEvents) return;
    if (key !== TASKS_KEY && key !== SHOP_KEY) return;
    localRevision++;
    if (activeUserId && ready) {
      scheduleUpload();
    } else {
      storageSet(GUEST_DIRTY_KEY, '1');
    }
  }

  try {
    Storage.prototype.setItem = function (key, value) {
      var result = nativeSetItem.apply(this, arguments);
      if (this === localStorage) onLocalStorageChange(String(key));
      return result;
    };
  } catch (e) {
    console.warn('[ShabbatPersonalSync] could not observe local storage changes', e);
  }

  function uploadLocalSnapshot(force) {
    if (!client || !activeUserId || busy || (!ready && !force)) return Promise.resolve(false);

    var userId = activeUserId;
    var revisionAtStart = localRevision;
    var weekKey;
    var snapshot;
    try {
      weekKey = getCurrentWeekKey();
      snapshot = readLocalSnapshot();
    } catch (e) {
      setStatus('לא ניתן לקרוא את הנתונים המקומיים לסנכרון.', true);
      return Promise.resolve(false);
    }

    busy = true;
    setStatus('מסנכרן הכנות אישיות וקניות...', false);

    return client.from(TABLE).upsert({
      user_id: userId,
      shabbat_week_key: weekKey,
      personal_tasks: snapshot.personal_tasks,
      shopping_items: snapshot.shopping_items
    }, { onConflict: 'user_id' }).then(function (result) {
      if (result.error) throw result.error;

      storageSet(OWNER_KEY, userId);
      storageRemove(GUEST_DIRTY_KEY);
      if (localRevision === revisionAtStart) {
        storageRemove(pendingKey(userId));
      } else {
        storageSet(pendingKey(userId), '1');
      }
      ready = true;
      setStatus('ההכנות האישיות ורשימת הקניות מסונכרנות לענן.');
      if (localRevision !== revisionAtStart) scheduleUpload();
      return true;
    }).catch(function (error) {
      console.error('[ShabbatPersonalSync] upload failed', error);
      setStatus('הסנכרון לענן נכשל. הנתונים נשארו שמורים במכשיר וינוסה שוב.', true);
      storageSet(pendingKey(userId), '1');
      return false;
    }).finally(function () {
      busy = false;
    });
  }

  function useCloudData(row) {
    if (!row || !Array.isArray(row.personal_tasks) || !Array.isArray(row.shopping_items)) {
      setStatus('הנתונים שבענן אינם בפורמט הצפוי. לא שיניתי את הנתונים במכשיר.', true);
      return Promise.resolve(false);
    }

    var currentWeek;
    try { currentWeek = getCurrentWeekKey(); }
    catch (e) {
      setStatus('לא הצלחתי לזהות את השבוע הנוכחי. הנתונים המקומיים לא שונו.', true);
      return Promise.resolve(false);
    }

    backupLocalSnapshot(activeUserId);
    var normalized = rollForward({
      personal_tasks: row.personal_tasks,
      shopping_items: row.shopping_items
    }, row.shabbat_week_key, currentWeek);

    try {
      writeLocalSnapshot(normalized, currentWeek);
    } catch (e) {
      setStatus('לא הצלחתי לטעון את הנתונים מהענן. הנתונים המקומיים לא שונו במכוון.', true);
      return Promise.resolve(false);
    }

    storageSet(OWNER_KEY, activeUserId);
    storageRemove(GUEST_DIRTY_KEY);
    storageRemove(pendingKey(activeUserId));
    ready = true;

    if (row.shabbat_week_key !== currentWeek) {
      setStatus('עודכנה הרשימה לשבוע החדש. שומר את העדכון בענן...');
      return uploadLocalSnapshot(true);
    }

    setStatus('ההכנות האישיות ורשימת הקניות נטענו מהענן.');
    return Promise.resolve(true);
  }

  function showConflict(row) {
    conflictRow = row;
    ready = false;
    setStatus('נמצאו שינויים במכשיר וגם נתונים קיימים בענן. לא שיניתי דבר. בחר איזו גרסה לשמור.', true);

    if (!statusElement) return;
    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:10px';

    var cloudButton = document.createElement('button');
    cloudButton.type = 'button';
    cloudButton.className = 'ghost';
    cloudButton.textContent = 'להשתמש בנתונים שבענן';
    cloudButton.addEventListener('click', function () {
      if (!conflictRow) return;
      var selected = conflictRow;
      conflictRow = null;
      actions.remove();
      useCloudData(selected);
    });

    var localButton = document.createElement('button');
    localButton.type = 'button';
    localButton.className = 'pbtn';
    localButton.textContent = 'להעלות את הנתונים מהמכשיר לענן';
    localButton.addEventListener('click', function () {
      conflictRow = null;
      actions.remove();
      ready = true;
      storageSet(pendingKey(activeUserId), '1');
      uploadLocalSnapshot(true);
    });

    actions.appendChild(cloudButton);
    actions.appendChild(localButton);
    statusElement.appendChild(actions);
  }

  function initializeUser(userId) {
    if (!client || !userId) return Promise.resolve(false);

    var existingOwner = storageGet(OWNER_KEY);
    if (existingOwner && existingOwner !== userId) {
      ready = false;
      setStatus('הנתונים המקומיים משויכים לחשבון אחר. הסנכרון נעצר כדי למנוע ערבוב בין משתמשים.', true);
      return Promise.resolve(false);
    }

    setStatus('בודק נתונים אישיים בענן...');
    return client.from(TABLE)
      .select('user_id,shabbat_week_key,personal_tasks,shopping_items,updated_at')
      .eq('user_id', userId)
      .maybeSingle()
      .then(function (result) {
        if (activeUserId !== userId) return false;
        if (result.error) throw result.error;

        var row = result.data;
        var hasPending = storageGet(pendingKey(userId)) === '1';
        var guestDirty = storageGet(GUEST_DIRTY_KEY) === '1';

        if (!row) {
          ready = true;
          return uploadLocalSnapshot(true);
        }

        if (hasPending || (existingOwner === userId && guestDirty)) {
          ready = true;
          return uploadLocalSnapshot(true);
        }

        if (guestDirty && existingOwner !== userId) {
          backupLocalSnapshot(userId);
          showConflict(row);
          return false;
        }

        return useCloudData(row);
      })
      .catch(function (error) {
        console.error('[ShabbatPersonalSync] initialization failed', error);
        setStatus('לא הצלחתי לטעון או לסנכרן נתונים אישיים. הנתונים המקומיים נשארו ללא שינוי.', true);
        return false;
      });
  }

  function handleSession(session) {
    var nextUserId = session && session.user ? session.user.id : null;
    if (nextUserId === activeUserId) return;

    if (debounceTimer) clearTimeout(debounceTimer);
    activeUserId = nextUserId;
    ready = false;
    conflictRow = null;

    if (!nextUserId) {
      setStatus('התחבר לחשבון כדי לסנכרן הכנות אישיות וקניות בין מכשירים.');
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
      console.error('[ShabbatPersonalSync] session check failed', error);
      setStatus('לא הצלחתי לבדוק את מצב ההתחברות לצורך סנכרון.', true);
    });
  }

  window.addEventListener('online', function () {
    if (activeUserId && storageGet(pendingKey(activeUserId)) === '1') {
      uploadLocalSnapshot(true);
    }
  });

  window.addEventListener('shabbatcloud', attach);
  document.addEventListener('shabbatcloud', attach);
  attach();

  var attachAttempts = 0;
  var attachTimer = setInterval(function () {
    attachAttempts++;
    attach();
    if (attached || attachAttempts >= 60) clearInterval(attachTimer);
  }, 500);

  window.ShabbatPersonalSync = {
    state: function () {
      return {
        userId: activeUserId,
        ready: ready,
        syncing: busy,
        pending: activeUserId ? storageGet(pendingKey(activeUserId)) === '1' : storageGet(GUEST_DIRTY_KEY) === '1'
      };
    },
    syncNow: function () { return uploadLocalSnapshot(true); }
  };
})();
