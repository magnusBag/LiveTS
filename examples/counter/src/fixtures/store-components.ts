/**
 * Test fixtures for shared stores (see docs/design/stores.md):
 *
 * - `cart` is a session store: the shop page (/fixtures/shop) and the cart
 *   page (/fixtures/cart) both show it, in any number of tabs of one browser.
 * - `sharedCounter` is a global store: every browser sees the same count.
 */

import { LiveView, html, Event, defineStore, type StoreHandle } from '@magnusbag/livets-core';

export const PRODUCTS = ['apple', 'pear', 'fig'] as const;

export const cart = defineStore('fixture-cart', {
  scope: 'session',
  initial: { items: [] as { sku: string; qty: number }[] },
  actions: {
    add(state, sku: string) {
      const found = state.items.some(item => item.sku === sku);
      return {
        items: found
          ? state.items.map(item => (item.sku === sku ? { sku, qty: item.qty + 1 } : item))
          : [...state.items, { sku, qty: 1 }]
      };
    },
    remove(state, sku: string) {
      return { items: state.items.filter(item => item.sku !== sku) };
    },
    clear() {
      return { items: [] };
    }
  }
});

export const sharedCounter = defineStore('fixture-shared-counter', {
  scope: 'global',
  initial: 0,
  actions: {
    increment: (count: number) => count + 1
  }
});

type Cart = StoreHandle<typeof cart>;

function cartCount(handle: Cart): number {
  return handle.state.items.reduce((sum, item) => sum + item.qty, 0);
}

function badge(handle: Cart): string {
  return html`<a id="cart-badge" href="/fixtures/cart" ts-nav
    >Cart (<span id="cart-count">${cartCount(handle)}</span>)</a
  >`;
}

function isProduct(value: unknown): value is (typeof PRODUCTS)[number] {
  return typeof value === 'string' && (PRODUCTS as readonly string[]).includes(value);
}

/** Product list with the cart badge in its header. */
export class ShopFixture extends LiveView {
  private cart!: Cart;

  mount(): void {
    this.cart = this.use(cart);
  }

  render(): string {
    return html`<div id="shop-fixture">
      <header>${badge(this.cart)}</header>
      <h1>Shop</h1>
      <ul>
        ${PRODUCTS.map(
          sku =>
            html`<li>
              ${sku}
              <button id="add-${sku}" ts-on:click="add" value="${sku}">Add ${sku}</button>
            </li>`
        )}
      </ul>
    </div>`;
  }

  @Event()
  add(payload: { target?: { value?: string } }): void {
    const sku = payload?.target?.value;
    if (isProduct(sku)) this.cart.actions.add(sku);
  }
}

/** The cart page: same badge, plus the lines and remove / clear buttons. */
export class CartFixture extends LiveView {
  private cart!: Cart;

  mount(): void {
    this.cart = this.use(cart);
  }

  render(): string {
    const { items } = this.cart.state;
    return html`<div id="cart-fixture">
      <header>${badge(this.cart)}</header>
      <h1>Your cart</h1>
      ${
        items.length === 0
          ? html`<p id="cart-empty">Your cart is empty</p>`
          : html`<ul id="cart-lines">
            ${items.map(
              item =>
                html`<li class="cart-line" data-sku="${item.sku}">
                  <span class="sku">${item.sku}</span> × <span class="qty">${item.qty}</span>
                  <button class="remove" ts-on:click="remove" value="${item.sku}">Remove</button>
                </li>`
            )}
          </ul>`
      }
      <button id="cart-clear" ts-on:click="clear">Clear</button>
      <a id="back-to-shop" href="/fixtures/shop" ts-nav>Back to the shop</a>
    </div>`;
  }

  @Event()
  remove(payload: { target?: { value?: string } }): void {
    const sku = payload?.target?.value;
    if (isProduct(sku)) this.cart.actions.remove(sku);
  }

  @Event()
  clear(): void {
    this.cart.actions.clear();
  }
}

/** One count for everyone. */
export class SharedCounterFixture extends LiveView {
  private counter!: StoreHandle<typeof sharedCounter>;

  mount(): void {
    this.counter = this.use(sharedCounter);
  }

  render(): string {
    return html`<div id="shared-counter-fixture">
      <h1>Shared count: <span id="shared-count">${this.counter.state}</span></h1>
      <button id="shared-increment" ts-on:click="increment">+1 for everyone</button>
    </div>`;
  }

  @Event()
  increment(): void {
    this.counter.actions.increment();
  }
}
