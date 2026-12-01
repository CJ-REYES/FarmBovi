import type { FileSystemAdapter, SaveFileResult } from '../types';

class WebFileSystemAdapter implements FileSystemAdapter {
  readonly supportsNativeSaveDialog = false;

  async saveBlobFile(blob: Blob, defaultFileName: string): Promise<SaveFileResult> {
    if (typeof document === 'undefined' || typeof URL === 'undefined') {
      return { saved: false, method: 'web-download' };
    }
    const objectUrl = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = defaultFileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      return { saved: true, method: 'web-download' };
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    }
  }
}

export function createFileSystemAdapter(): FileSystemAdapter {
  return new WebFileSystemAdapter();
}
