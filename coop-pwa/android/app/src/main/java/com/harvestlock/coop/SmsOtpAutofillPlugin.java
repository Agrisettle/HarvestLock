package com.harvestlock.coop;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Build;
import android.provider.Telephony;
import android.telephony.SmsMessage;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Issue #623: Android SMS OTP autofill. Listens for incoming SMS while the
 * login screen is open and forwards a message's OTP code to the web bundle as
 * `otpReceived`. Restricted to the exact configured code length so unrelated
 * numbers in an SMS are never treated as the code.
 */
@CapacitorPlugin(name = "SmsOtpAutofill")
public class SmsOtpAutofillPlugin extends Plugin {
    private BroadcastReceiver smsReceiver;
    private int otpLength = 6;

    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject result = new JSObject();
        result.put("available", getContext().getPackageManager().hasSystemFeature("android.hardware.telephony"));
        call.resolve(result);
    }

    @PluginMethod
    public void start(PluginCall call) {
        Integer requested = call.getInt("otpLength", 6);
        otpLength = requested != null && requested > 0 ? requested : 6;

        if (smsReceiver != null) {
            call.resolve();
            return;
        }

        smsReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null || !Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction())) return;
                SmsMessage[] messages = Telephony.Sms.Intents.getMessagesFromIntent(intent);
                if (messages == null) return;
                StringBuilder body = new StringBuilder();
                for (SmsMessage message : messages) {
                    if (message != null && message.getMessageBody() != null) {
                        body.append(message.getMessageBody());
                    }
                }
                Pattern pattern = Pattern.compile("\\b(\\d{" + otpLength + "})\\b");
                Matcher matcher = pattern.matcher(body.toString());
                if (matcher.find()) {
                    JSObject event = new JSObject();
                    event.put("code", matcher.group(1));
                    notifyListeners("otpReceived", event);
                }
            }
        };

        IntentFilter filter = new IntentFilter(Telephony.Sms.Intents.SMS_RECEIVED_ACTION);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getContext().registerReceiver(smsReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            getContext().registerReceiver(smsReceiver, filter);
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (smsReceiver != null) {
            try {
                getContext().unregisterReceiver(smsReceiver);
            } catch (IllegalArgumentException ignored) {
                // Already unregistered.
            }
            smsReceiver = null;
        }
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        if (smsReceiver != null) {
            try {
                getContext().unregisterReceiver(smsReceiver);
            } catch (IllegalArgumentException ignored) {
                // Already unregistered.
            }
            smsReceiver = null;
        }
        super.handleOnDestroy();
    }
}
