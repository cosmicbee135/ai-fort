/**
 * Player vitals: health + shield with a HUD binding.
 * - Shield absorbs damage first (unless the damage bypasses shields, like fall damage).
 * - A white "trail" bar lingers briefly where damage was taken, then drains to the new value.
 * - A red screen-edge vignette flashes on every hit.
 */
export class Health {
  constructor({ maxHealth = 100, maxShield = 100, startHealth = 100, startShield = 50 } = {}) {
    this.maxHealth = maxHealth;
    this.maxShield = maxShield;
    this.startHealth = startHealth;
    this.startShield = startShield;
    this.health = startHealth;
    this.shield = startShield;

    // Trail values lag behind the real values so recent damage stays visible for a moment.
    this.trailHealth = startHealth;
    this.trailShield = startShield;
    this.trailDelay = 0; // seconds before the trail starts draining
    this.flashTimer = 0; // seconds remaining on the red damage vignette

    // Cache DOM references once; update() only writes when a value actually changes.
    this.dom = {
      healthFill: document.querySelector('#vitals .health .bar-fill'),
      healthTrail: document.querySelector('#vitals .health .bar-trail'),
      healthValue: document.getElementById('health-value'),
      shieldFill: document.querySelector('#vitals .shield .bar-fill'),
      shieldTrail: document.querySelector('#vitals .shield .bar-trail'),
      shieldValue: document.getElementById('shield-value'),
      flash: document.getElementById('damage-flash'),
    };
    this._last = {}; // last strings written to each DOM property
    this._render();
  }

  get isDead() {
    return this.health <= 0;
  }

  /**
   * Apply damage. Shield soaks damage first, the remainder hits health.
   * @returns {number} damage actually dealt
   */
  damage(amount, { bypassShield = false } = {}) {
    if (amount <= 0 || this.isDead) return 0;
    let remaining = amount;
    if (!bypassShield) {
      const absorbed = Math.min(this.shield, remaining);
      this.shield -= absorbed;
      remaining -= absorbed;
    }
    this.health = Math.max(0, this.health - remaining);
    this.trailDelay = 0.5; // keep the damage chunk visible for half a second
    this.flashTimer = 0.35;
    return amount;
  }

  canHeal(cap = this.maxHealth) {
    return this.health < cap;
  }

  canShield(cap = this.maxShield) {
    return this.shield < cap;
  }

  /** Heal up to `cap`. Returns false if already at or above the cap. */
  heal(amount, cap = this.maxHealth) {
    if (!this.canHeal(cap)) return false;
    this.health = Math.min(cap, this.health + amount);
    // Healing should never show a damage trail below the new value.
    this.trailHealth = Math.max(this.trailHealth, this.health);
    return true;
  }

  /** Add shield up to `cap`. Returns false if already at or above the cap. */
  addShield(amount, cap = this.maxShield) {
    if (!this.canShield(cap)) return false;
    this.shield = Math.min(cap, this.shield + amount);
    this.trailShield = Math.max(this.trailShield, this.shield);
    return true;
  }

  /** Back to spawn values (used after elimination). */
  reset() {
    this.health = this.startHealth;
    this.shield = this.startShield;
    this.trailHealth = this.health;
    this.trailShield = this.shield;
    this.trailDelay = 0;
    this.flashTimer = 0;
  }

  update(dt) {
    // After the delay, drain the trail toward the real value at a fixed 80 points per second.
    this.trailDelay -= dt;
    if (this.trailDelay <= 0) {
      const drain = 80 * dt;
      this.trailHealth = Math.max(this.health, this.trailHealth - drain);
      this.trailShield = Math.max(this.shield, this.trailShield - drain);
    }
    this.flashTimer = Math.max(0, this.flashTimer - dt);
    this._render();
  }

  /** Write a style/text value only when it changed (avoids layout work every frame). */
  _set(key, el, prop, value) {
    if (this._last[key] === value) return;
    this._last[key] = value;
    if (prop === 'text') el.textContent = value;
    else el.style[prop] = value;
  }

  _render() {
    const d = this.dom;
    const pct = (v, max) => `${((v / max) * 100).toFixed(2)}%`;
    this._set('hf', d.healthFill, 'width', pct(this.health, this.maxHealth));
    this._set('ht', d.healthTrail, 'width', pct(this.trailHealth, this.maxHealth));
    this._set('hv', d.healthValue, 'text', String(Math.ceil(this.health)));
    this._set('sf', d.shieldFill, 'width', pct(this.shield, this.maxShield));
    this._set('st', d.shieldTrail, 'width', pct(this.trailShield, this.maxShield));
    this._set('sv', d.shieldValue, 'text', String(Math.ceil(this.shield)));
    this._set('fl', d.flash, 'opacity', (this.flashTimer / 0.35).toFixed(3));
  }
}
