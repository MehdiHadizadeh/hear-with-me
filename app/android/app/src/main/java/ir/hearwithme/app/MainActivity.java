package ir.hearwithme.app;

import android.os.Bundle;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Local plugins are registered before the bridge starts.
        registerPlugin(SystemAudioPlugin.class);
        // Short of memory, Android ends the page's process first, and by default the
        // whole app with it, the running share included. The page can be made again.
        bridgeBuilder.addWebViewListener(new WebViewListener() {
            @Override
            public boolean onRenderProcessGone(WebView webView, RenderProcessGoneDetail detail) {
                runOnUiThread(MainActivity.this::recreate);
                return true;
            }
        });
        super.onCreate(savedInstanceState);
        // The bridge has just asked for the site itself, with nothing on screen until
        // it answers. The bundled page asks for it instead: see www/offline.html.
        if (getBridge() != null) getBridge().getWebView().loadUrl(getBridge().getErrorUrl()); // null: no WebView on this phone
    }
}
