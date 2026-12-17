// ---------- Simple original SVG icons (48x48 viewBox, white silhouettes) ----------
const ICONS = {
  pickaxe:
    '<svg viewBox="0 0 48 48"><path d="M7 17C15 7 31 5 43 11l-2 4C31 11 20 12 12 19z"/><rect x="22" y="10" width="5" height="34" rx="2.5" transform="rotate(-18 24.5 27)"/></svg>',
  rifle:
    '<svg viewBox="0 0 48 48"><path d="M3 19h27l4-3h11v6h-6v4H28l-3 9h-7l2-9h-5l-2 5H8l1-5H3z"/></svg>',
  shotgun:
    '<svg viewBox="0 0 48 48"><path d="M2 20h34v-2h9v6H30v3h-9l-4 8h-7l3-8H2z"/><rect x="22" y="25" width="9" height="3" rx="1"/></svg>',
  medkit:
    '<svg viewBox="0 0 48 48"><rect x="18" y="7" width="12" height="7" rx="2"/><rect x="7" y="12" width="34" height="27" rx="4"/><path fill="#c0392b" d="M21 16h6v6h6v6h-6v6h-6v-6h-6v-6h6z"/></svg>',
  shieldPotion:
    '<svg viewBox="0 0 48 48"><path d="M19 5h10v4h-2v7l9 14a6 6 0 0 1-5 9H17a6 6 0 0 1-5-9l9-14V9h-2z"/><path fill="#3d8bff" d="M15 30h18l1.5 2.5A3 3 0 0 1 32 36H16a3 3 0 0 1-2.5-3.5z"/></svg>',
};

// Generic loot-tier colors used for the slot stripe.
export const RARITY_COLORS = {
  common: '#9aa0a6',
  uncommon: '#4caf50',
  rare: '#3d8bff',
  epic: '#a259ff',
  legendary: '#f5a623',
};

/**
 * Item definitions. `kind` decides how Left-Click behaves:
 * - melee: short-range swing (harvesting tool)
 * - gun: hitscan with magazine, reserve ammo and reload
 * - consumable: channel for useTime seconds, then apply effect
 * `held` picks which placeholder mesh the player holds.
 */
export const ITEM_DEFS = {
  pickaxe: {
    name: 'Harvesting Tool',
    kind: 'melee',
    held: 'pickaxe',
    rarity: 'common',
    icon: ICONS.pickaxe,
    fireInterval: 0.5,
    damage: 50, // per swing against build pieces (double on a glowing weak-point)
    range: 3.0, // meters from the player's chest
    draw: 0.15, // seconds before it can swing after being equipped
  },
  rifle: {
    name: 'Assault Rifle',
    kind: 'gun',
    held: 'rifle',
    rarity: 'rare',
    icon: ICONS.rifle,
    fireInterval: 0.18, // full auto while held (5.5 shots/s)
    damage: 30,
    pellets: 1,
    magSize: 30,
    ammoType: 'medium',
    reloadTime: 2.0,
    range: 250,
    draw: 0.5, // pullout time
    hipSpread: 1.0, // degrees, base cone at hip
    adsSpread: 0.25, // degrees, base cone when aimed
    bloomSpread: 3.5, // extra degrees at full bloom
    bloomPerShot: 0.22,
    crosshairBase: 6, // px gap of the crosshair at rest
  },
  shotgun: {
    name: 'Pump Shotgun',
    kind: 'gun',
    held: 'shotgun',
    rarity: 'uncommon',
    icon: ICONS.shotgun,
    fireInterval: 1.25,
    damage: 9, // per pellet
    pellets: 10, // fixed pattern, 90 damage if every pellet lands
    magSize: 5,
    ammoType: 'shells',
    reloadTime: 2.5,
    range: 250,
    draw: 0.4, // pullout time
    hipSpread: 5.5,
    adsSpread: 4.0,
    bloomSpread: 0,
    bloomPerShot: 0,
    crosshairBase: 22,
  },
  medkit: {
    name: 'Med Kit',
    kind: 'consumable',
    held: 'consumable',
    rarity: 'uncommon',
    icon: ICONS.medkit,
    useTime: 4.0,
    effect: 'health',
    amount: 100,
    cap: 100,
    maxStack: 3,
  },
  shieldPotion: {
    name: 'Shield Potion',
    kind: 'consumable',
    held: 'consumable',
    rarity: 'rare',
    icon: ICONS.shieldPotion,
    useTime: 3.0,
    effect: 'shield',
    amount: 50,
    cap: 100,
    maxStack: 3,
  },
};

export const SLOT_COUNT = 5; // inventory slots, not counting the harvesting tool

/**
 * Inventory: harvesting tool (index 0) + 5 slots (indices 1..5).
 * Owns ammo, reloading and consumable channeling, and renders its own HUD row.
 */
export class Inventory {
  constructor() {
    // Starting loadout. Slot entries hold per-instance state (mag for guns, count for consumables).
    this.slots = [
      { id: 'rifle', mag: 30 },
      { id: 'shotgun', mag: 5 },
      { id: 'medkit', count: 2 },
      { id: 'shieldPotion', count: 3 },
      null, // empty slot
    ];
    this.pickaxeEntry = { id: 'pickaxe' };
    this.ammo = { medium: 150, shells: 24 }; // shared reserve pools by ammo type

    this.selected = 1; // 0 = harvesting tool, 1..5 = inventory slots
    this.reloading = false;
    this.reloadTimer = 0;
    this.channel = null; // { def, entry, time } while a consumable is being used
    this.dirty = true; // HUD needs re-rendering

    this._buildHud();
    this.render();
  }

  // ---------- Selection ----------

  /** Entry at a HUD index (0 = harvesting tool). */
  entryAt(index) {
    return index === 0 ? this.pickaxeEntry : this.slots[index - 1];
  }

  get currentEntry() {
    return this.entryAt(this.selected);
  }

  /** Item definition of the selected slot, or null for an empty slot. */
  get currentDef() {
    const entry = this.currentEntry;
    return entry ? ITEM_DEFS[entry.id] : null;
  }

  select(index) {
    if (index < 0 || index > SLOT_COUNT || index === this.selected) return;
    this.cancelActions(); // swapping items cancels reloads and heals
    this.selected = index;
    this.dirty = true;
  }

  /** Mouse-wheel cycling. Skips empty slots and wraps around. */
  cycle(direction) {
    const total = SLOT_COUNT + 1;
    let index = this.selected;
    for (let n = 0; n < total; n++) {
      index = (index + direction + total) % total;
      if (this.entryAt(index)) {
        this.select(index);
        return;
      }
    }
  }

  cancelActions() {
    if (this.reloading || this.channel) this.dirty = true;
    this.reloading = false;
    this.reloadTimer = 0;
    this.channel = null;
  }

  // ---------- Guns ----------

  consumeRound() {
    const entry = this.currentEntry;
    if (entry && entry.mag > 0) {
      entry.mag -= 1;
      this.dirty = true;
    }
  }

  startReload() {
    const def = this.currentDef;
    const entry = this.currentEntry;
    if (!def || def.kind !== 'gun' || this.reloading) return false;
    if (entry.mag >= def.magSize || this.ammo[def.ammoType] <= 0) return false;
    this.reloading = true;
    this.reloadTimer = def.reloadTime;
    this.dirty = true;
    return true;
  }

  // ---------- Consumables ----------

  /** Begin using the selected consumable if it would actually help. */
  startChannel(health) {
    const def = this.currentDef;
    const entry = this.currentEntry;
    if (!def || def.kind !== 'consumable' || this.channel || entry.count <= 0) return false;
    const useful = def.effect === 'health' ? health.canHeal(def.cap) : health.canShield(def.cap);
    if (!useful) return false;
    this.channel = { def, entry, time: 0 };
    return true;
  }

  /** Progress for the center-screen action bar, or null when idle. */
  get action() {
    if (this.reloading) {
      const def = this.currentDef;
      return { label: 'Reloading', t: 1 - this.reloadTimer / def.reloadTime };
    }
    if (this.channel) {
      return { label: this.channel.def.name, t: this.channel.time / this.channel.def.useTime };
    }
    return null;
  }

  update(dt, health) {
    // Reload finishes all at once: move as many rounds from reserve into the magazine as fit.
    if (this.reloading) {
      this.reloadTimer -= dt;
      if (this.reloadTimer <= 0) {
        const def = this.currentDef;
        const entry = this.currentEntry;
        const take = Math.min(def.magSize - entry.mag, this.ammo[def.ammoType]);
        entry.mag += take;
        this.ammo[def.ammoType] -= take;
        this.reloading = false;
        this.dirty = true;
      }
    }

    // Consumable channel: apply the effect when the timer completes, then use up one item.
    if (this.channel) {
      const ch = this.channel;
      ch.time += dt;
      if (ch.time >= ch.def.useTime) {
        if (ch.def.effect === 'health') health.heal(ch.def.amount, ch.def.cap);
        else health.addShield(ch.def.amount, ch.def.cap);
        ch.entry.count -= 1;
        this.channel = null;
        if (ch.entry.count <= 0) {
          // Stack used up: clear the slot and fall back to the harvesting tool.
          const slotIndex = this.slots.indexOf(ch.entry);
          if (slotIndex >= 0) this.slots[slotIndex] = null;
          this.selected = 0;
        }
        this.dirty = true;
      }
    }

    if (this.dirty) this.render();
  }

  // ---------- HUD ----------

  _buildHud() {
    const container = document.getElementById('inventory');
    container.innerHTML = '';
    this.slotEls = [];
    for (let index = 0; index <= SLOT_COUNT; index++) {
      const slot = document.createElement('div');
      slot.className = index === 0 ? 'inv-slot tool' : 'inv-slot';
      slot.innerHTML = `<span class="inv-key">${index + 1}</span><span class="inv-icon"></span><span class="inv-count"></span>`;
      container.appendChild(slot);
      this.slotEls.push({
        root: slot,
        icon: slot.querySelector('.inv-icon'),
        count: slot.querySelector('.inv-count'),
        lastId: undefined,
      });
    }
    this.nameEl = document.getElementById('item-name');
    this.magEl = document.getElementById('ammo-mag');
    this.reserveEl = document.getElementById('ammo-reserve');
    this.ammoEl = document.getElementById('ammo');
  }

  render() {
    this.dirty = false;
    for (let index = 0; index <= SLOT_COUNT; index++) {
      const els = this.slotEls[index];
      const entry = this.entryAt(index);
      const def = entry ? ITEM_DEFS[entry.id] : null;

      els.root.classList.toggle('selected', index === this.selected);
      els.root.classList.toggle('empty', !def);
      els.root.style.setProperty('--rarity', def ? RARITY_COLORS[def.rarity] : 'transparent');

      // Only swap the SVG markup when the item in this slot changes.
      const id = entry ? entry.id : null;
      if (els.lastId !== id) {
        els.icon.innerHTML = def ? def.icon : '';
        els.lastId = id;
      }

      let countText = '';
      if (def && def.kind === 'gun') countText = String(entry.mag);
      else if (def && def.kind === 'consumable') countText = `x${entry.count}`;
      els.count.textContent = countText;
    }

    // Selected item name + ammo readout above the vitals.
    const def = this.currentDef;
    this.nameEl.textContent = def ? def.name : 'Empty';
    if (def && def.kind === 'gun') {
      this.ammoEl.style.display = '';
      this.magEl.textContent = String(this.currentEntry.mag);
      this.reserveEl.textContent = String(this.ammo[def.ammoType]);
    } else {
      this.ammoEl.style.display = 'none';
    }
  }
}
