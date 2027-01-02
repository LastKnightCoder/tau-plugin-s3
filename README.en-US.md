# S3 Sync Storage

Sync your Tau notes, conversations, and attachments to S3-compatible storage such as AWS S3, Cloudflare R2, or MinIO, so you can access the same library across desktop and mobile devices. Private buckets work out of the box without enabling public access.

## Getting Started

1. Install **S3 Sync Storage** from the Plugin Center, then enable it under **Installed** on the Plugins page.
2. Open **Settings** on the plugin details page.
3. Fill in **Access Key ID**, **Secret Access Key**, **Bucket**, and **Region**. For S3-compatible services such as R2 or MinIO, also fill in **Service endpoint**. If your provider requires a specific **Addressing style**, select it according to their documentation. **Directory** is optional.
4. Save and test the connection, then go to **Settings → Sync** and select this service to check status, upload, download, or enable automatic sync. Saving settings does not automatically switch your active sync service.

Fill in **Custom User-Agent** only if your storage service requires a specific client identifier, using the value specified by your provider. Otherwise, leave it blank.

## FAQ

**Permission denied?** Verify that your access keys are correct, that they have read and write permissions for the bucket, and that **Service endpoint** and **Region** are entered accurately.

**What does HTTP 429 or 503 mean?** Your storage service may be throttling requests or temporarily unavailable. When automatic sync is enabled, incremental sync waits before retrying. A full-library upload ends the current attempt and restores local editing; retrying later reuses chunks already uploaded. Avoid repeatedly clicking retry.

**How does incremental sync prevent overwrites?** Choose a service that supports conditional writes. Tau asks the service to create a file only if it doesn't already exist. If the service ignores this condition and two devices write to the same file at once, the second write can overwrite the first.

**Can multiple libraries share the same storage location?** No. Use a separate storage location for each library (you can separate them using **Directory**), otherwise data will overwrite each other.

**Does disabling the plugin delete my data?** No. Both your settings and synced data stay intact and work again once you re-enable the plugin. You cannot disable or uninstall the plugin while a sync is in progress; wait until it finishes first.

## Notes

- Works on desktop and mobile. If you also use the asset upload plugin, sync and upload credentials are configured separately and do not affect each other.
- Your access keys are the keys to your storage. Never share them with others or include them in screenshots or issue reports.
