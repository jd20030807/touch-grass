(() => {
  const fallback = {
    id: 'stretch',
    title: 'Time for a break',
    message: 'Move around for a moment.',
    durationSeconds: 18
  };

  function decodePayload() {
    try {
      const encoded = new URLSearchParams(location.search).get('data');
      if (!encoded) return fallback;
      const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      return { ...fallback, ...JSON.parse(new TextDecoder().decode(bytes)) };
    } catch {
      return fallback;
    }
  }

  const payload = decodePayload();
  const popup = window.touchGrassPopup;
  const native = window.webkit?.messageHandlers;
  const rewardAction = (action, fields = {}) => native.touchGrassRewards.postMessage({ action, ...fields });

  function closeReminder() {
    window.clearTimeout(timer);
    if (native?.touchGrass) {
      native.touchGrass.postMessage('close');
      return;
    }
    window.close();
  }

  const title = document.querySelector('#title');
  const message = document.querySelector('#message');
  const banner = document.querySelector('#banner');
  const pet = document.querySelector('#pet');
  const petPair = document.querySelector('#pet-pair');
  const icon = document.querySelector('#icon');
  const iconText = document.querySelector('#icon-text');
  const placeholder = document.querySelector('#placeholder');
  const close = document.querySelector('#close');
  const progress = document.querySelector('#progress');
  let timer;

  if (popup?.mode === 'shop') {
    banner.hidden = true;
    void openShop();
    return;
  }

  title.textContent = payload.title;
  message.textContent = payload.message;
  document.title = `Touch Grass — ${payload.title}`;

  function showFallback() {
    pet.hidden = true;
    petPair.hidden = true;
    if (payload.iconUrl) {
      icon.src = payload.iconUrl;
      icon.alt = `${payload.id} reminder icon`;
      placeholder.hidden = false;
    } else {
      iconText.textContent = payload.iconText || '•';
      iconText.hidden = false;
    }
  }

  // Two portraits means the pair layout, whether this is the welcome banner or a
  // reminder with no animation of its own.
  if (Array.isArray(payload.assetUrls) && payload.assetUrls.length >= 2) {
    banner.classList.add('banner--welcome');
    let failed = false;
    for (const [index, assetUrl] of payload.assetUrls.slice(0, 2).entries()) {
      const image = document.createElement('img');
      image.src = assetUrl;
      image.alt = '';
      image.className = `visual__pair-cat visual__pair-cat--${index + 1}`;
      image.addEventListener('error', () => {
        if (failed) return;
        failed = true;
        showFallback();
      });
      petPair.append(image);
    }
    petPair.hidden = false;
  } else if (payload.assetUrl) {
    pet.src = payload.assetUrl;
    pet.alt = payload.companionName
      ? `${payload.companionName} doing the ${payload.id} reminder`
      : `${payload.id} reminder`;
    pet.hidden = false;
    pet.addEventListener('error', showFallback);
  } else showFallback();

  function startTimer(duration) {
    progress.hidden = false;
    progress.style.setProperty('--duration', `${duration}s`);
    timer = window.setTimeout(closeReminder, duration * 1000);
  }

  function stopTimer() {
    window.clearTimeout(timer);
    progress.hidden = true;
  }

  const duration = Math.max(5, Number(payload.durationSeconds) || 18);
  if (popup?.linger) stopTimer();
  else startTimer(duration);

  close.addEventListener('click', () => {
    if (close.disabled) return;
    closeReminder();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close.click();
  });

  if (!popup) return;
  const questions = {
    water: 'Did you drink some water?',
    eyes: 'Did you rest your eyes?',
    stretch: 'Did you stretch?',
    walk: 'Did you take a walk?',
    snack: 'Did you have a snack?',
    lunch: 'Did you have lunch?',
    dinner: 'Did you have dinner?',
    'bedtime-wind-down': 'Did you start winding down?',
    bedtime: 'Are you calling it a night?'
  };
  const yes = document.querySelector('#yes');
  const no = document.querySelector('#no');
  const feedback = document.querySelector('#reminder-feedback');
  banner.classList.add('banner--interactive');
  document.querySelector('#follow-up').hidden = false;
  const question = document.querySelector('#follow-up-question');
  question.textContent = questions[payload.eventId] ?? 'Did you take a break?';
  if (popup.mode === 'demo') document.querySelector('#coin-award').hidden = true;
  no.addEventListener('click', closeReminder);
  yes.addEventListener('click', async (event) => {
    if (!event.isTrusted || yes.disabled) return;
    yes.disabled = no.disabled = close.disabled = true;
    feedback.hidden = true;
    stopTimer();
    try {
      if (popup.mode === 'earn') await rewardAction('claim');
      native.touchGrass.postMessage('open-shop');
    } catch (error) {
      feedback.textContent = error.message || 'Couldn’t save your coin. Try again.';
      feedback.hidden = false;
      yes.disabled = no.disabled = false;
      if (!popup.linger) startTimer(duration);
    } finally {
      close.disabled = false;
    }
  });

  function coinLabel(number) {
    return `${number} ${number === 1 ? 'coin' : 'coins'}`;
  }

  function propUrl(item) {
    return new URL(`../assets/rewards/${item.id}.svg`, location.href).href;
  }

  async function openShop() {
    const shop = document.querySelector('#shop');
    const dismiss = document.querySelector('#shop-close');
    const balance = document.querySelector('#balance');
    const earned = document.querySelector('#earned');
    const picker = document.querySelector('#companion');
    const shopPet = document.querySelector('#shop-pet');
    const prop = document.querySelector('#shop-prop');
    const shelf = document.querySelector('#shelf');
    const status = document.querySelector('#shop-status');
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let receipt;
    let busy = true;
    let fade;
    let effectTimer;
    let shopData;

    function dismissShop() {
      fade?.cancel();
      closeReminder();
    }

    function resetShopTimeout() {
      if (!popup.autoDismissShop) return;
      window.clearTimeout(timer);
      fade?.cancel();
      if (busy || shop.matches(':hover')) return;
      timer = window.setTimeout(() => {
        // The shop may open beneath a pointer that hasn't moved yet.
        if (shop.matches(':hover')) return;
        if (reducedMotion.matches) {
          closeReminder();
          return;
        }
        fade = shop.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 220, easing: 'ease-out', fill: 'forwards'
        });
        fade.finished.then(() => {
          if (!shop.matches(':hover')) closeReminder();
          else resetShopTimeout();
        }, () => {}); // Re-entering the shop cancels the fade.
      }, 5000);
    }

    shop.hidden = false;
    dismiss.addEventListener('click', dismissShop);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') dismissShop();
    });
    if (popup.autoDismissShop) {
      shop.addEventListener('pointerenter', resetShopTimeout);
      shop.addEventListener('pointerleave', resetShopTimeout);
    }
    shopPet.addEventListener('error', () => { shopPet.hidden = true; });

    const selectedCompanion = () => shopData.companions.find(({ id }) => id === picker.value);

    function showCompanion(item) {
      const companion = selectedCompanion();
      const animation = item && companion?.animations[item.id];
      const url = reducedMotion.matches ? companion?.portraitUrl : animation || companion?.idleUrl;
      shopPet.hidden = !url;
      shopPet.alt = companion?.name ?? '';
      if (url) shopPet.src = url;
      const overlay = item && item.id !== 'saucer' ? item : null;
      prop.hidden = !overlay;
      if (overlay) prop.src = propUrl(overlay);
    }

    function setWallet(totals) {
      Object.assign(shopData, totals);
      balance.textContent = coinLabel(shopData.balance);
      earned.textContent = `${coinLabel(shopData.earned)} earned from breaks`;
    }

    async function applyItem(action, item, button) {
      if (busy) return;
      window.clearTimeout(effectTimer);
      showCompanion();
      const companion = selectedCompanion();
      const signature = action === 'purchase' ? `buy:${item.id}` : `use:${item.id}:${companion?.id}`;
      if (receipt?.signature !== signature) receipt = { signature, id: crypto.randomUUID() };
      busy = true;
      resetShopTimeout();
      picker.disabled = true;
      for (const control of shelf.querySelectorAll('button')) control.disabled = true;
      status.textContent = action === 'purchase' ? 'Buying your treat…' : 'Getting your treat ready…';
      try {
        setWallet(await rewardAction(action, { receiptId: receipt.id, itemId: item.id, companionId: companion?.id ?? '' }));
        receipt = null;
        if (action === 'purchase') {
          status.textContent = `${item.name} is yours. Use it now or save it for later.`;
        } else {
          showCompanion(item);
          status.textContent = item.id === 'yarn'
            ? `${companion.name} is playing with the yarn ball.`
            : item.id === 'saucer'
              ? `You served ${companion.name} some water.`
              : `You gave ${companion.name} a fish biscuit.`;
          effectTimer = window.setTimeout(() => showCompanion(), 4200);
        }
      } catch (error) {
        status.textContent = error.message || 'Try that again.';
      } finally {
        busy = false;
        picker.disabled = false;
        renderShelf();
        const focusTarget = document.getElementById(button.id);
        if (focusTarget && !focusTarget.disabled) focusTarget.focus();
        else if (action === 'purchase') document.getElementById(`use-${item.id}`)?.focus();
        else picker.focus();
        resetShopTimeout();
      }
    }

    function renderShelf() {
      const items = shopData.catalog.map((item) => {
        const row = document.createElement('li');
        row.className = 'shelf__item';
        const image = document.createElement('img');
        image.className = 'shelf__art';
        image.alt = '';
        image.src = propUrl(item);
        const details = document.createElement('div');
        const name = document.createElement('strong');
        name.textContent = item.name;
        const cost = document.createElement('small');
        const owned = shopData.inventory[item.id] ?? 0;
        cost.textContent = `${coinLabel(item.coins)} · ${owned} owned`;
        details.append(name, cost);
        const buy = document.createElement('button');
        buy.id = `purchase-${item.id}`;
        buy.type = 'button';
        buy.className = 'pill';
        buy.textContent = 'Buy';
        buy.setAttribute('aria-label', `Buy ${item.name} for ${coinLabel(item.coins)}`);
        buy.disabled = shopData.balance < item.coins;
        buy.addEventListener('click', () => void applyItem('purchase', item, buy));
        const use = document.createElement('button');
        use.id = `use-${item.id}`;
        use.type = 'button';
        use.className = 'pill pill--yes';
        use.textContent = item.verb;
        use.setAttribute('aria-label', `${item.verb} · ${item.name}`);
        use.disabled = owned === 0 || !selectedCompanion();
        use.addEventListener('click', () => void applyItem('use', item, use));
        row.append(image, details, buy, use);
        return row;
      });
      shelf.replaceChildren(...items);
    }

    try {
      shopData = await rewardAction('shop');
      for (const companion of shopData.companions) {
        picker.add(new Option(companion.name, companion.id, false, companion.selected || companion.id === payload.companionId));
      }
      if (shopData.companions.some(({ id }) => id === payload.companionId)) picker.value = payload.companionId;
      picker.disabled = shopData.companions.length === 0;
      picker.addEventListener('change', () => {
        window.clearTimeout(effectTimer);
        showCompanion();
        renderShelf();
      });
      setWallet(shopData);
      showCompanion();
      renderShelf();
      status.textContent = 'Tap Yes on any break reminder to earn 1 coin.';
    } catch (error) {
      status.textContent = error.message || 'Couldn’t open the treat shop. Close it and try again.';
    } finally {
      busy = false;
      resetShopTimeout();
    }
  }
})();
