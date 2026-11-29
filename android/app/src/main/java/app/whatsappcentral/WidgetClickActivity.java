package app.whatsappcentral;

import android.app.Activity;
import android.app.ActivityOptions;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.widget.Toast;

/**
 * Receives the widget's taps and shows nothing on the screen. A tap on a tab switches
 * the tab. A tap on a note opens this app on that note. A tap on a conversation opens it
 * in the official WhatsApp app for its number (see Official):
 * - WhatsApp shows a notification for that chat (and this app may read notifications):
 *   press WhatsApp's own "Switch account" button on it, which switches the account and
 *   opens the chat, or the notification itself when the chat's account is open.
 * - Otherwise, when the number has its own app (or is the +55 number): open the chat.
 * - Otherwise (the second account inside WhatsApp): open WhatsApp's chat list with a
 *   note to switch the account.
 * Without WhatsApp, the chat opens in this app, as before.
 */
public class WidgetClickActivity extends Activity {
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        Intent in = getIntent();
        String tab = in.getStringExtra("tab");
        String chat = in.getStringExtra("chat");
        if (tab != null) {
            int id = in.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0);
            getSharedPreferences("widget", MODE_PRIVATE).edit().putString("tab" + id, tab).commit();
            UnreadWidget.refresh(this);
        } else if (chat == null || chat.indexOf('|') < 0
                || !openOfficial(chat.substring(chat.indexOf('|') + 1), in.getStringExtra("own"), in.getStringExtra("name"))) {
            Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (chat != null) open.putExtra("chat", chat);
            if (in.hasExtra("note")) open.putExtra("note", in.getLongExtra("note", 0));
            startActivity(open);
        }
        finish();
        overridePendingTransition(0, 0);
    }

    private boolean openOfficial(String chatId, String own, String name) {
        PackageManager pm = getPackageManager();
        String pkg = Official.packageFor(pm, own);
        if (pkg == null) return false;
        WaNotifications.Seen note = WaNotifications.forChat(name);
        Log.i("WCWidget", "tap: notification access " + (WaNotifications.running != null)
                + ", notification for the chat " + (note == null ? "none" : note.switchAccount != null ? "with Switch account" : "without Switch account"));
        if (note != null && press(note.switchAccount != null ? note.switchAccount : note.open)) return true;
        try {
            if (Official.opensDirectly(pm, own)) {
                startActivity(Official.chatScreen(pkg, chatId));
                return true;
            }
            Intent list = Official.chatList(pm, pkg);
            if (list == null) return false;
            startActivity(list);
            Toast.makeText(this, "This chat is in your other WhatsApp account. Tap ⋮, then Switch account, then open the chat.",
                    Toast.LENGTH_LONG).show();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** Presses a WhatsApp button. From Android 14 the presser must allow it to open a screen. */
    private boolean press(PendingIntent pi) {
        if (pi == null) return false;
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                ActivityOptions o = ActivityOptions.makeBasic();
                o.setPendingIntentBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED);
                pi.send(this, 0, null, null, null, null, o.toBundle());
            } else {
                pi.send();
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }
}
