import * as vscode from 'vscode';
import * as https from 'https';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export class ExtensionUpdater {
  private static readonly GITHUB_REPO = 'mquand/Claude-Session-Manager-';

  public static async checkForUpdates(context: vscode.ExtensionContext, manual: boolean = false): Promise<void> {
    const currentVersion = context.extension.packageJSON.version || '0.0.0';

    try {
      const release = await this.getLatestRelease();
      if (!release || !release.tag_name) {
        if (manual) {
          vscode.window.showInformationMessage('Không tìm thấy thông tin bản phát hành trên GitHub.');
        }
        return;
      }

      const latestVersion = release.tag_name.replace(/^v/, '');
      const isNewer = this.compareSemver(latestVersion, currentVersion) > 0;

      if (!isNewer) {
        if (manual) {
          vscode.window.showInformationMessage(`Bạn đang sử dụng phiên bản mới nhất (v${currentVersion}).`);
        }
        return;
      }

      const vsixAsset = release.assets?.find((a: any) => a.name && a.name.endsWith('.vsix'));
      if (!vsixAsset) {
        if (manual) {
          vscode.window.showWarningMessage(
            `Đã có phiên bản mới v${latestVersion} trên GitHub nhưng chưa có file cài đặt .vsix đính kèm.`,
            'Xem GitHub'
          ).then(choice => {
            if (choice === 'Xem GitHub') {
              vscode.env.openExternal(vscode.Uri.parse(release.html_url));
            }
          });
        }
        return;
      }

      const choice = await vscode.window.showInformationMessage(
        `Đã có bản cập nhật mới v${latestVersion} cho Claude Session Manager! (Hiện tại: v${currentVersion})`,
        'Cập nhật ngay',
        'Xem chi tiết',
        'Để sau'
      );

      if (choice === 'Xem chi tiết') {
        vscode.env.openExternal(vscode.Uri.parse(release.html_url));
      } else if (choice === 'Cập nhật ngay') {
        await this.performUpdate(vsixAsset.browser_download_url, vsixAsset.name, latestVersion);
      }
    } catch (err: any) {
      if (manual) {
        const msg = err?.code === 'ENOTFOUND' || String(err?.message || '').includes('ENOTFOUND')
          ? 'Không kết nối được tới GitHub (lỗi DNS/mạng). Vui lòng kiểm tra kết nối mạng hoặc thử lại sau.'
          : (err?.message || err);
        vscode.window.showErrorMessage(`Kiểm tra cập nhật thất bại: ${msg}`);
      }
    }
  }

  private static async performUpdate(downloadUrl: string, fileName: string, targetVersion: string): Promise<void> {
    const tempDir = os.tmpdir();
    const destPath = path.join(tempDir, fileName);

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Đang cập nhật Claude Session Manager lên v${targetVersion}...`,
        cancellable: false
      },
      async (progress) => {
        progress.report({ increment: 0, message: 'Đang tải file cài đặt từ GitHub...' });
        await this.downloadWithRedirects(downloadUrl, destPath);

        progress.report({ increment: 60, message: 'Đang tiến hành cài đặt...' });
        try {
          const vsixUri = vscode.Uri.file(destPath);
          await vscode.commands.executeCommand('workbench.extensions.installExtension', vsixUri);
          progress.report({ increment: 100, message: 'Hoàn tất cài đặt!' });

          const reloadChoice = await vscode.window.showInformationMessage(
            `Đã cập nhật thành công lên v${targetVersion}! Vui lòng tải lại cửa sổ để áp dụng.`,
            'Khởi động lại ngay'
          );

          if (reloadChoice === 'Khởi động lại ngay') {
            vscode.commands.executeCommand('workbench.action.reloadWindow');
          }
        } finally {
          try {
            if (fs.existsSync(destPath)) {
              fs.unlinkSync(destPath);
            }
          } catch {}
        }
      }
    );
  }

  private static async getLatestRelease(): Promise<any> {
    const url = `https://api.github.com/repos/${this.GITHUB_REPO}/releases/latest`;
    const headers = {
      'User-Agent': 'VSCode-Claude-Session-Manager',
      'Accept': 'application/vnd.github.v3+json'
    };

    if (typeof (globalThis as any).fetch === 'function') {
      try {
        const res = await (globalThis as any).fetch(url, { headers });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
        return await res.json();
      } catch {
        // Fallback to Node https with IPv4
      }
    }

    return new Promise((resolve, reject) => {
      const options: https.RequestOptions = {
        hostname: 'api.github.com',
        path: `/repos/${this.GITHUB_REPO}/releases/latest`,
        family: 4,
        timeout: 10000,
        headers
      };

      const req = https.get(options, (res) => {
        if (res.statusCode === 404) {
          return resolve(null);
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`GitHub API HTTP ${res.statusCode}`));
        }

        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('Request timeout')));
      req.on('error', reject);
    });
  }

  private static async downloadWithRedirects(url: string, destPath: string, maxRedirects: number = 5): Promise<void> {
    if (typeof (globalThis as any).fetch === 'function') {
      try {
        const res = await (globalThis as any).fetch(url, {
          headers: { 'User-Agent': 'VSCode-Claude-Session-Manager' },
          redirect: 'follow'
        });
        if (!res.ok) throw new Error(`Tải file thất bại (HTTP ${res.status})`);
        const buf = Buffer.from(await res.arrayBuffer());
        await fs.promises.writeFile(destPath, buf);
        return;
      } catch {
        // Fallback to Node https with IPv4
      }
    }

    return new Promise((resolve, reject) => {
      if (maxRedirects <= 0) {
        return reject(new Error('Quá nhiều lần chuyển hướng'));
      }

      const client = url.startsWith('https:') ? https : http;
      const req = client.get(url, { family: 4, timeout: 15000, headers: { 'User-Agent': 'VSCode-Claude-Session-Manager' } } as any, (res) => {
        if (res.statusCode && [301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
          return resolve(this.downloadWithRedirects(res.headers.location, destPath, maxRedirects - 1));
        }

        if (res.statusCode !== 200) {
          return reject(new Error(`Tải file thất bại (HTTP ${res.statusCode})`));
        }

        const fileStream = fs.createWriteStream(destPath);
        res.pipe(fileStream);

        fileStream.on('finish', () => {
          fileStream.close();
          resolve();
        });

        fileStream.on('error', (err) => {
          fs.unlink(destPath, () => {});
          reject(err);
        });
      });
      req.on('timeout', () => req.destroy(new Error('Download timeout')));
      req.on('error', reject);
    });
  }

  public static compareSemver(v1: string, v2: string): number {
    const p1 = v1.split('.').map(n => parseInt(n, 10) || 0);
    const p2 = v2.split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(p1.length, p2.length);
    for (let i = 0; i < len; i++) {
      const num1 = p1[i] || 0;
      const num2 = p2[i] || 0;
      if (num1 > num2) return 1;
      if (num1 < num2) return -1;
    }
    return 0;
  }
}
