package app.whatsappcentral;

import android.content.Intent;
import android.content.pm.PackageManager;

/**
 * The official WhatsApp apps on the phone. The +55 number is meant for WhatsApp and the
 * other number for WhatsApp Business. When WhatsApp Business is not installed, WhatsApp
 * can hold both numbers as two accounts, with only one open at a time.
 */
final class Official {
    static final String MESSENGER = "com.whatsapp";
    static final String BUSINESS = "com.whatsapp.w4b";

    private Official() {
    }

    static boolean installed(PackageManager pm, String pkg) {
        try {
            pm.getPackageInfo(pkg, 0);
            return true;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    static boolean isBrazil(String ownNumber) {
        return ownNumber != null && ownNumber.replaceAll("\\D", "").startsWith("55");
    }

    /**
     * The official app for an account of this app: WhatsApp for the +55 number, WhatsApp
     * Business for the other one; the other app when only one is installed. Null when
     * neither is installed.
     */
    static String packageFor(PackageManager pm, String ownNumber) {
        String first = isBrazil(ownNumber) ? MESSENGER : BUSINESS;
        String second = first.equals(MESSENGER) ? BUSINESS : MESSENGER;
        if (installed(pm, first)) return first;
        return installed(pm, second) ? second : null;
    }

    /**
     * Whether a chat can open straight in the app: true when the number is in the app
     * meant for it. False when the non-Brazil number has no WhatsApp Business and so
     * shares WhatsApp with the +55 number as a second account. No other app can see or
     * change which account is open there (WhatsApp keeps its switch screen private, and
     * on this phone Android gave an accessibility service nothing from WhatsApp, 28/11),
     * and opening the chat in the wrong account lets a reply go out from the wrong number.
     */
    static boolean opensDirectly(PackageManager pm, String ownNumber) {
        return isBrazil(ownNumber) || installed(pm, BUSINESS);
    }

    /**
     * WhatsApp's chat screen for one chat id, the same request its own conversation
     * shortcuts send. It works for people and for groups. Without CLEAR_TOP, Android only
     * brings back the chat that was open last (seen on the phone, 28/11).
     */
    static Intent chatScreen(String pkg, String chatId) {
        return new Intent(Intent.ACTION_VIEW)
                .setClassName(pkg, "com.whatsapp.Conversation")
                .putExtra("jid", chatId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    }

    /** WhatsApp's chat list, closing a chat left open on top of it. */
    static Intent chatList(PackageManager pm, String pkg) {
        Intent home = new Intent().setClassName(pkg, "com.whatsapp.home.ui.HomeActivity")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (pm.resolveActivity(home, 0) != null) return home;
        Intent launch = pm.getLaunchIntentForPackage(pkg);
        return launch == null ? null : launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }
}
