# OneDrive (App Folder)

- **This plugin is NOT an official Microsoft / OneDrive product.** The plugin just uses Microsoft's [OneDrive's public API](https://docs.microsoft.com/en-us/onedrive/developer/rest-api).
- After the authorization, the plugin can read your name and email, and read and write files in your OneDrive's `/Apps/remotely-save` folder.**The free version of Remotely Save only connects to App Folder, while the PRO version can connect to the root folder in Onedrive.** 
- If you decide to authorize this plugin to connect to OneDrive, please go to plugin's settings, and choose OneDrive then follow the instructions.
- Password-based end-to-end encryption is also supported. But please be aware that **the vault name itself is not encrypted**.
- If you want to sync the files across multiple devices, **your vault name should be the same** while using default settings.

## Step-by-Step Multi-Device Setup (Desktop ↔ Mobile)

> Thanks to [@Mayome](https://github.com/Mayome) for contributing the original community walkthrough in [Discussion #428](https://github.com/remotely-save/remotely-save/discussions/428)!

On mobile (iOS / iPadOS / Android), Obsidian cannot directly open folders inside the OneDrive mobile app due to mobile OS app sandbox isolation. Instead, **Remotely Save** syncs directly between OneDrive in the cloud and a local Obsidian vault on each device (you do not need the OneDrive app installed on your phone or tablet).

### Step 1: Sync your existing vault from Desktop (PC / Mac / Linux) to OneDrive

1. **Back up your local vault** before setting up sync for the first time.
2. In your existing Desktop vault, install and enable **Remotely Save** from Obsidian's Community Plugins, select **OneDrive for personal (App Folder)** in settings, and follow the instructions to authorize your Microsoft account (if you use end-to-end encryption, configure your password and encryption method now).
3. Trigger a manual sync (click the circular-arrows Remotely Save icon in the left ribbon, or run **Remotely Save: Start/Stop Sync** from the Command Palette).
4. Check OneDrive on the web (<https://onedrive.live.com/>) and confirm that your vault folder and notes appear under `/Apps/remotely-save/<YourVaultName>`.

### Step 2: Pull and sync that vault onto Mobile (iOS / iPadOS / Android)

1. Open Obsidian on your mobile device and **create a brand-new local vault with the exact same name** as your Desktop vault (case-sensitive—for example, if your PC vault is named `obsidian personal`, name the new mobile vault `obsidian personal`, or configure **Change The Remote Base Directory** to match).
2. **Keep this new vault completely empty** before your first sync—do **not** create any notes or folders inside it yet, so the initial sync cleanly downloads your remote files without conflicts.
3. Go directly to **Settings → Community plugins** inside this new vault, then download, enable, and configure **Remotely Save**.
   - *Note*: Obsidian isolates plugins and `.obsidian` settings **per vault**, so every vault you sync on iOS, Android, or Desktop requires its own **Remotely Save** installation and authorization.
4. Authorize the same personal OneDrive account (and enter the exact same encryption password if you enabled encryption in Step 1).
5. Run a manual sync (via the Command Palette, mobile navigation/ribbon action, or the file/editor menu). Your notes and folders from OneDrive will download into your mobile vault, and bidirectional sync is now ready!

*(Tip: Syncing a vault created on Mobile to Desktop works the exact same way in reverse—sync from Mobile to OneDrive first, then create a new empty folder with the exact same vault name on Desktop, open it as a vault in Obsidian, install Remotely Save, authorize OneDrive, and run sync.)*

## FAQ

### How about OneDrive for Business?

This plugin only works for "OneDrive for personal", and not works for "OneDrive for Business" (yet). See [#11](https://github.com/fyears/remotely-save/issues/11) to further details.

### I cannot find `/Apps/remotely-save` folder

Mystically some users report that their OneDrive generate `/Application/Graph` instead of `/Apps/remotely-save`. See [#517](https://github.com/remotely-save/remotely-save/issues/517).

The solution is simple:

1. Backup your vault manually.
2. Go to onedrive website (<https://onedrive.live.com/>), and rename `/Application/Graph` to `/Application/remotely-save` (right click on the folder and you will see rename option)
3. Come back to Obsidian and try to sync!

### Empty file is not uploaded

Onedrive's API does not allow uploading empty files. You can choose to skip them or raise errors in Remotely Save plugin's settings.

### How to connect to root folder rather than the App Folder?

As of June 2024, this is a new PRO feature. See the [doc](../onedrivefull/README.md).
