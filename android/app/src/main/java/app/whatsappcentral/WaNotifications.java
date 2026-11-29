package app.whatsappcentral;

import android.app.Notification;
import android.app.PendingIntent;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import java.util.ArrayList;
import java.util.List;

/**
 * Reads the official WhatsApp's notifications on the screen, only after the user allows
 * it in Settings (Notification read, reply and control). Stores nothing.
 *
 * WhatsApp holds both numbers as two accounts, one open at a time, and lets no other app
 * switch. Its notification for a message in the account that is not open carries a
 * "Switch account" button, which switches and opens that chat. A widget tap presses
 * that button (or the notification itself, for the open account).
 */
public class WaNotifications extends NotificationListenerService {
    static volatile WaNotifications running;

    /** One WhatsApp notification: the chat name it shows and what pressing it does. */
    static class Seen {
        String title;
        long when;
        PendingIntent open, switchAccount;
    }

    @Override
    public void onListenerConnected() {
        running = this;
    }

    @Override
    public void onListenerDisconnected() {
        running = null;
    }

    private static boolean isSwitchButton(CharSequence label) {
        String s = label == null ? "" : label.toString().toLowerCase();
        return s.startsWith("switch account") || s.contains("trocar de conta") || s.contains("alternar conta");
    }

    private static Seen read(StatusBarNotification sbn) {
        String pkg = sbn.getPackageName();
        if (!Official.MESSENGER.equals(pkg) && !Official.BUSINESS.equals(pkg)) return null;
        Notification n = sbn.getNotification();
        if ((n.flags & Notification.FLAG_GROUP_SUMMARY) != 0) return null;
        Bundle x = n.extras;
        CharSequence t = x.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE);
        if (t == null) t = x.getCharSequence(Notification.EXTRA_TITLE);
        if (t == null) return null;
        Seen s = new Seen();
        s.title = t.toString().trim();
        s.when = sbn.getPostTime();
        s.open = n.contentIntent;
        if (n.actions != null) {
            for (Notification.Action a : n.actions) if (isSwitchButton(a.title)) s.switchAccount = a.actionIntent;
        }
        return s;
    }

    /** WhatsApp notifications on the screen now; empty without access. */
    static List<Seen> active() {
        List<Seen> out = new ArrayList<>();
        WaNotifications l = running;
        if (l == null) return out;
        try {
            for (StatusBarNotification n : l.getActiveNotifications()) {
                Seen s = read(n);
                if (s != null) out.add(s);
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    /** The newest WhatsApp notification whose chat name is exactly this one, or null. */
    static Seen forChat(String name) {
        if (name == null || name.trim().isEmpty()) return null;
        Seen best = null;
        for (Seen s : active()) {
            if (!s.title.equals(name.trim())) continue;
            if (best == null || s.when > best.when) best = s;
        }
        return best;
    }
}
