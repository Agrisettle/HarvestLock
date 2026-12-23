package com.harvestlock.coop;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Issue #623: native periodic background sync for the cooperative app.
 * Schedules a JobScheduler job that wakes the app periodically so pending
 * offline queue work can flush even when the WebView is closed. The minimum
 * interval is 15 minutes, matching Android's JobScheduler floor.
 */
@CapacitorPlugin(name = "BackgroundSync")
public class BackgroundSyncPlugin extends Plugin {
    private static final int JOB_ID = 6241;

    @PluginMethod
    public void schedule(PluginCall call) {
        Integer requested = call.getInt("intervalMinutes", 15);
        int interval = Math.max(15, requested == null ? 15 : requested);

        JobInfo job = new JobInfo.Builder(
                JOB_ID,
                new ComponentName(getContext().getPackageName(), BackgroundSyncJobService.class.getName()))
                .setPeriodic(interval * 60_000L)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPersisted(true)
                .build();

        JobScheduler scheduler = (JobScheduler) getContext().getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler != null) {
            scheduler.schedule(job);
        }
        call.resolve();
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        JobScheduler scheduler = (JobScheduler) getContext().getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler != null) {
            scheduler.cancel(JOB_ID);
        }
        call.resolve();
    }
}
