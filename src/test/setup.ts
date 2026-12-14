import "@testing-library/jest-dom/vitest";

// jsdom tidak menyediakan IntersectionObserver; Hairline menggunakannya
// untuk tahu kapan figure terlihat di layar. Mock no-op cukup untuk tes:
// figure dirender sebagai kotak kosong dan tidak pernah menerima
// notifikasi "terlihat", jadi tidak ada animasi yang berjalan di tes.
class MockIntersectionObserver implements IntersectionObserver {
  readonly root: Element | Document | null = null;
  readonly rootMargin = "";
  readonly scrollMargin = "";
  readonly thresholds: readonly number[] = [];
  constructor(_callback: IntersectionObserverCallback) {}
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

if (typeof globalThis.IntersectionObserver === "undefined") {
  globalThis.IntersectionObserver = MockIntersectionObserver;
}

// jsdom juga tidak menyediakan window.matchMedia; Hairline memakainya
// untuk prefers-reduced-motion. Mock selalu "tidak reduced" cukup untuk tes.
if (
  typeof window !== "undefined" &&
  typeof window.matchMedia !== "function"
) {
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}
