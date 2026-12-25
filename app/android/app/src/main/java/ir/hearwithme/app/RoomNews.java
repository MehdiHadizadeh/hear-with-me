package ir.hearwithme.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

/**
 * Notifications for a host who is in another app: someone arrived, someone reacted,
 * the share ended by itself. Seen and felt, never heard: a notification sound lands
 * on top of the song everyone is listening to, and some players pause for it.
 */
final class RoomNews {

    // A channel's sound cannot be changed once it exists, so the silent one has a
    // name of its own and replaces the first.
    private static final String CHANNEL = "room_news";
    private static final String FIRST_CHANNEL = "room_activity";

    private RoomNews() { }

    /** A newer one with the same tag replaces the older. */
    static void post(Context context, String title, String body, String tag) {
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel first = manager.getNotificationChannel(FIRST_CHANNEL);
            boolean refused = first != null && first.getImportance() == NotificationManager.IMPORTANCE_NONE;
            NotificationChannel channel = new NotificationChannel(CHANNEL, "اتفاق‌های اتاق",
                refused ? NotificationManager.IMPORTANCE_NONE : NotificationManager.IMPORTANCE_DEFAULT);
            channel.setDescription("وقتی کسی میاد تو اتاقت، واکنش نشون می‌ده یا پخش قطع می‌شه");
            channel.setSound(null, null);
            channel.enableVibration(true);
            manager.createNotificationChannel(channel);
            manager.deleteNotificationChannel(FIRST_CHANNEL);
        }
        PendingIntent open = PendingIntent.getActivity(context, 2,
            new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE);
        try {
            NotificationManagerCompat.from(context).notify(tag, 1, new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_wave)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setContentIntent(open)
                .setAutoCancel(true)
                // Android 15+ hides private notifications while the screen is captured, which
                // is exactly when these are posted.
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .build());
        } catch (SecurityException e) {
            // Not allowed to notify (Android 13+): the page says it when it is next seen.
        }
    }
}
