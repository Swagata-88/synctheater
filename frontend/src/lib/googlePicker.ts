export type GooglePickerResult =
  | { action: 'picked'; fileId: string; name?: string; mimeType?: string }
  | { action: 'cancel' };

export interface OpenGooglePickerOptions {
  accessToken: string;
  apiKey: string;
  appId?: string;
}

const SUPPORTED_PICKER_VIDEO_MIME_TYPES = [
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
  'video/x-matroska',
].join(',');

let gapiLoadPromise: Promise<void> | null = null;

export function resetGooglePickerLoaderForTests() {
  gapiLoadPromise = null;
}

export function loadGooglePickerApi(): Promise<void> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Google Picker is only available in the browser.'));
  }

  const win = window as any;
  if (win.google?.picker && win.gapi) {
    return Promise.resolve();
  }

  if (gapiLoadPromise) {
    return gapiLoadPromise;
  }

  gapiLoadPromise = new Promise<void>((resolve, reject) => {
    const loadPickerModule = () => {
      if (!win.gapi?.load) {
        gapiLoadPromise = null;
        reject(new Error('Google API client failed to initialize.'));
        return;
      }
      win.gapi.load('picker', {
        callback: () => {
          if (win.google?.picker) {
            resolve();
          } else {
            gapiLoadPromise = null;
            reject(new Error('Google Picker library failed to load.'));
          }
        },
        onerror: () => {
          gapiLoadPromise = null;
          reject(new Error('Failed to load Google Picker module.'));
        },
      });
    };

    if (win.gapi?.load) {
      loadPickerModule();
      return;
    }

    const existingScript = document.querySelector<HTMLScriptElement>(
      'script[src="https://apis.google.com/js/api.js"]'
    );
    if (existingScript) {
      existingScript.addEventListener('load', loadPickerModule, { once: true });
      existingScript.addEventListener(
        'error',
        () => {
          gapiLoadPromise = null;
          reject(new Error('Failed to load Google API script.'));
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://apis.google.com/js/api.js';
    script.async = true;
    script.defer = true;
    script.onload = loadPickerModule;
    script.onerror = () => {
      gapiLoadPromise = null;
      reject(new Error('Failed to load Google API script.'));
    };
    document.head.appendChild(script);
  });

  return gapiLoadPromise;
}

export async function openGoogleDriveVideoPicker(
  options: OpenGooglePickerOptions,
  loader: () => Promise<void> = loadGooglePickerApi
): Promise<GooglePickerResult> {
  if (!options.accessToken) {
    throw new Error('Google Drive authorization token is required.');
  }
  if (!options.apiKey) {
    throw new Error('Google Picker API key (NEXT_PUBLIC_GOOGLE_API_KEY) is not configured.');
  }

  await loader();

  const googlePicker = (window as any)?.google?.picker;
  if (!googlePicker?.PickerBuilder || !googlePicker?.DocsView) {
    throw new Error('Google Picker API is unavailable.');
  }

  return new Promise<GooglePickerResult>((resolve) => {
    const view = new googlePicker.DocsView(googlePicker.ViewId.DOCS_VIDEOS)
      .setIncludeFolders(true)
      .setMimeTypes(SUPPORTED_PICKER_VIDEO_MIME_TYPES);

    const builder = new googlePicker.PickerBuilder()
      .addView(view)
      .setOAuthToken(options.accessToken)
      .setDeveloperKey(options.apiKey)
      .setTitle('Select a Google Drive Video')
      .setCallback((data: any) => {
        if (data?.action === googlePicker.Action.PICKED) {
          const doc = data.docs?.[0];
          const fileId = doc?.[googlePicker.Document.ID] || doc?.id;
          if (!fileId) {
            resolve({ action: 'cancel' });
            return;
          }
          resolve({
            action: 'picked',
            fileId: String(fileId),
            name: doc?.[googlePicker.Document.NAME] || doc?.name,
            mimeType: doc?.[googlePicker.Document.MIME_TYPE] || doc?.mimeType,
          });
        } else if (data?.action === googlePicker.Action.CANCEL) {
          resolve({ action: 'cancel' });
        }
      });

    if (options.appId) {
      builder.setAppId(options.appId);
    }

    const picker = builder.build();
    picker.setVisible(true);
  });
}
