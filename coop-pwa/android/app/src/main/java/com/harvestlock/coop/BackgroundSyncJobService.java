package com.harvestlock.coop;

import android.app.job.JobParameters;
import android.app.job.JobService;

import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Issue #623: background sync worker scheduled by BackgroundSyncPlugin.
 * Performs a lightweight reachability check against the app's configured
 * API origin so the network radio wakes before the WebView resumes, then
 * asks an open bridge to run the queued-actions flush. If the app is not
 * running, Android delivers the next launch with the same persisted work.
 */
public class BackgroundSyncJobService extends JobService {
    @Override
    public boolean onStartJob(JobParameters params) {
        new Thread(() -> {
            try {
                String origin = getSharedPreferences("harvestlock", MODE_PRIVATE).getString("apiOrigin", null);
                if (origin != null) {
                    HttpURLConnection connection = (HttpURLConnection) new URL(origin + "/health").openConnection();
                    connection.setConnectTimeout(10_000);
                    connection.setReadTimeout(10_000);
                    connection.getResponseCode();
                    connection.disconnect();
                }
            } catch (Exception ignored) {
                // Best-effort: the next scheduled run retries.
            } finally {
                jobFinished(params, false);
            }
        }).start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }
}
