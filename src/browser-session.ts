import { WebContentsView } from 'electron';
import { randomUUID } from 'crypto';

export interface BrowserSessionOptions {
  folderId: string;
  url: string;
}

const BARE_HOST = /^[\w-]+(\.[\w-]+)+(\/.*)?$/i;

// Resting bounds for a browser session that isn't currently assigned to a
// visible pane: a real size (so getPageText()/executeJavaScript keep
// working -- those don't need an on-screen compositor surface), just
// positioned off the window entirely. Note capturePagePng() is the one
// operation that genuinely needs the session on-screen first (Chromium's
// capturePage() needs an actual composited surface, which a fully
// off-window view doesn't have) -- see mcp-bridge's captureBrowserPng,
// which asks the renderer to show the session in a pane before capturing.
export const OFFSCREEN_BOUNDS = { x: -10000, y: 0, width: 1280, height: 800 };

// Turns whatever a user types into the address bar into a real URL: pass
// through anything that already has a scheme, treat "example.com"-shaped
// text as a host to https://-prefix, and send everything else (plain search
// terms) to a web search -- same heuristic every browser's address bar uses.
export function resolveAddressBarInput(input: string): string {
  const trimmed = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  if (BARE_HOST.test(trimmed)) return `https://${trimmed}`;
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}

// One per embedded "Chrome session" pane. Wraps a WebContentsView (the
// current Electron API for compositing a second, independently-navigable
// page into a window alongside the main renderer's DOM) so a folder can have
// real, navigable browser tabs that live in the pane-split layout next to
// terminal sessions -- e.g. watching an OAuth setup page side by side with
// the Claude Code session walking through it.
export class BrowserSession {
  readonly id = randomUUID();
  readonly folderId: string;
  name = 'New Tab';
  url: string;
  loading = false;
  readonly view: WebContentsView;

  onUpdate?: () => void;

  constructor(opts: BrowserSessionOptions) {
    this.folderId = opts.folderId;
    this.url = opts.url;

    // contextIsolation/sandbox on, nodeIntegration off: this view renders
    // arbitrary third-party pages (OAuth consent screens, anything the user
    // navigates to), unlike the main window's own trusted renderer -- it must
    // never get Node or Electron API access.
    this.view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    // "Visible" here means "should be drawn at all", distinct from its
    // on-screen position (setBounds) -- without this a freshly created view
    // never paints a frame, so capturePagePng() would always come back as a
    // zero-byte image until a human happened to put it in an on-screen pane.
    this.view.setVisible(true);

    const wc = this.view.webContents;
    wc.on('did-start-loading', () => {
      this.loading = true;
      this.onUpdate?.();
    });
    wc.on('did-stop-loading', () => {
      this.loading = false;
      this.onUpdate?.();
    });
    wc.on('page-title-updated', (_e, title) => {
      if (title) this.name = title;
      this.onUpdate?.();
    });
    wc.on('did-navigate', (_e, url) => {
      this.url = url;
      this.onUpdate?.();
    });
    wc.on('did-navigate-in-page', (_e, url) => {
      this.url = url;
      this.onUpdate?.();
    });
    // Popup windows (OAuth providers sometimes use popup-based flows) get a
    // plain native window rather than being swallowed -- denying them outright
    // would silently break exactly the flow this feature exists to help with.
    wc.setWindowOpenHandler(() => ({ action: 'allow' }));

    wc.loadURL(resolveAddressBarInput(this.url)).catch(() => {});
  }

  navigate(input: string): void {
    const target = resolveAddressBarInput(input);
    this.url = target;
    this.view.webContents.loadURL(target).catch(() => {});
  }

  goBack(): void {
    const nav = this.view.webContents.navigationHistory;
    if (nav.canGoBack()) nav.goBack();
  }

  goForward(): void {
    const nav = this.view.webContents.navigationHistory;
    if (nav.canGoForward()) nav.goForward();
  }

  reload(): void {
    this.view.webContents.reload();
  }

  stop(): void {
    this.view.webContents.stop();
  }

  // Coordinates are relative to the view's own content, same space as
  // capturePagePng()'s image -- so a caller can screenshot, find where to
  // click, and click, without needing to know the pane's on-screen position.
  click(x: number, y: number): void {
    const wc = this.view.webContents;
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  }

  // Inserts text directly into whatever's currently focused (click() a field
  // first), rather than synthesizing one keyboard event per character --
  // works reliably against JS-controlled inputs that only care about the
  // resulting value, same as an IME commit would.
  typeText(text: string): void {
    this.view.webContents.insertText(text);
  }

  // For keys that aren't "text", e.g. Enter to submit a form or Tab to move
  // to the next field. `key` is an Electron accelerator key code such as
  // 'Enter', 'Tab', 'Escape', 'Backspace', 'ArrowDown'.
  pressKey(key: string): void {
    const wc = this.view.webContents;
    wc.sendInputEvent({ type: 'keyDown', keyCode: key });
    wc.sendInputEvent({ type: 'keyUp', keyCode: key });
  }

  rename(name: string): void {
    const trimmed = name.trim();
    if (trimmed) this.name = trimmed;
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.view.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    });
  }

  async capturePagePng(): Promise<Buffer> {
    const img = await this.view.webContents.capturePage();
    return img.toPNG();
  }

  async getPageText(): Promise<string> {
    try {
      return await this.view.webContents.executeJavaScript('document.body ? document.body.innerText : ""');
    } catch {
      return '';
    }
  }

  destroy(): void {
    this.view.webContents.close();
  }
}
