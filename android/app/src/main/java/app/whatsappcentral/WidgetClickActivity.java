package app.whatsappcentral;

import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.widget.Toast;

/**
 * Receives the widget's taps and shows nothing on the screen. A tap on a tab switches
 * the tab. A tap on a note opens this app on that note. A tap on a conversation opens it
 * in the official WhatsApp app for its number (see Official). When the number shares
 * WhatsApp with the +55 number as a second account, WhatsApp opens on its chat list with
 * a note to switch the account. Without WhatsApp, the chat opens in this app, as before.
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
                || !openOfficial(chat.substring(chat.indexOf('|') + 1), in.getStringExtra("own"))) {
            Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (chat != null) open.putExtra("chat", chat);
            if (in.hasExtra("note")) open.putExtra("note", in.getLongExtra("note", 0));
            startActivity(open);
        }
        finish();
        overridePendingTransition(0, 0);
    }

    private boolean openOfficial(String chatId, String own) {
        PackageManager pm = getPackageManager();
        String pkg = Official.packageFor(pm, own);
        if (pkg == null) return false;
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
}
