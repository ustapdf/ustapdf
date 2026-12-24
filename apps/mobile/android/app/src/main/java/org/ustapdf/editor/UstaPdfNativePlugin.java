package org.ustapdf.editor;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;

import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;

/**
 * Native side of apps/editor/src/android.ts: the Android equivalents of the Electron main process
 * (file dialogs via the Storage Access Framework, "Open with", sharing, and PKI network requests).
 * Files are identified by their content:// URI, which the editor keeps as the document's path.
 */
@CapacitorPlugin(name = "UstaPdfNative")
public class UstaPdfNativePlugin extends Plugin {

    private static final int MAX_HTTP = 10 * 1024 * 1024;
    private final List<JSObject> pending = new ArrayList<>();

    @Override
    public void load() {
        Intent intent = getActivity().getIntent();
        if (intent != null) {
            pending.addAll(filesFromIntent(intent));
            getActivity().setIntent(new Intent(Intent.ACTION_MAIN)); // do not reopen after a restart
        }
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        for (JSObject f : filesFromIntent(intent)) notifyListeners("openFile", f, true);
    }

    @PluginMethod
    public void pendingFiles(PluginCall call) {
        JSArray arr = new JSArray();
        for (JSObject f : pending) arr.put(f);
        pending.clear();
        call.resolve(new JSObject().put("files", arr));
    }

    /* ------------------------------------------------------------ open */

    @PluginMethod
    public void openDocuments(PluginCall call) {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("application/pdf");
        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        startActivityForResult(call, i, "openResult");
    }

    @ActivityCallback
    private void openResult(PluginCall call, ActivityResult result) {
        JSArray arr = new JSArray();
        if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            Intent data = result.getData();
            List<Uri> uris = new ArrayList<>();
            ClipData clip = data.getClipData();
            if (clip != null) for (int k = 0; k < clip.getItemCount(); k++) uris.add(clip.getItemAt(k).getUri());
            else if (data.getData() != null) uris.add(data.getData());
            for (Uri u : uris) {
                persist(u);
                try {
                    arr.put(fileObject(u));
                } catch (IOException e) {
                    call.reject("Cannot read " + u + ": " + e.getMessage());
                    return;
                }
            }
        }
        call.resolve(new JSObject().put("files", arr));
    }

    @PluginMethod
    public void readDocument(PluginCall call) {
        try {
            Uri u = Uri.parse(call.getString("uri", ""));
            if (!outside(u)) { call.reject("only documents chosen by the user can be opened"); return; }
            call.resolve(new JSObject().put("base64", b64(readAll(u))));
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    /* ------------------------------------------------------------ save */

    @PluginMethod
    public void saveDocument(PluginCall call) {
        String uri = call.getString("uri");
        boolean saveAs = Boolean.TRUE.equals(call.getBoolean("saveAs", false));
        if (!saveAs && uri != null && uri.startsWith("content:")) {
            Uri u = Uri.parse(uri);
            try {
                write(u, data(call));
                call.resolve(new JSObject().put("uri", uri).put("name", displayName(u)));
                return;
            } catch (Exception ignored) {
                // read-only source (e.g. opened from another app): ask where to save instead
            }
        }
        String mime = call.getString("mime", "application/pdf");
        String name = new File(call.getString("name", "document.pdf")).getName();
        if ("application/pdf".equals(mime) && !name.toLowerCase().endsWith(".pdf")) name += ".pdf";
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType(mime);
        i.putExtra(Intent.EXTRA_TITLE, name);
        startActivityForResult(call, i, "saveResult");
    }

    @ActivityCallback
    private void saveResult(PluginCall call, ActivityResult result) {
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            call.resolve(new JSObject()); // cancelled
            return;
        }
        Uri u = result.getData().getData();
        persist(u);
        try {
            write(u, data(call));
            call.resolve(new JSObject().put("uri", u.toString()).put("name", displayName(u)));
        } catch (Exception e) {
            call.reject("Cannot save: " + e.getMessage());
        }
    }

    @PluginMethod
    public void share(PluginCall call) {
        try {
            File dir = new File(getContext().getCacheDir(), "share");
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
            File f = new File(dir, new File(call.getString("name", "document.pdf")).getName());
            try (OutputStream out = new FileOutputStream(f)) {
                out.write(data(call));
            }
            Uri u = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("application/pdf");
            send.putExtra(Intent.EXTRA_STREAM, u);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(Intent.createChooser(send, f.getName()));
            call.resolve();
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    /* ------------------------------------------------------------ PKI http (time-stamps, OCSP, CRL, CA certs) */

    @PluginMethod
    public void pkiHttp(PluginCall call) {
        String url = call.getString("url", "");
        String body = call.getString("base64");
        String type = call.getString("contentType");
        if (!url.matches("(?i)^https?://.*")) { call.reject("only http(s) URLs are allowed"); return; }
        if (body != null && !"application/timestamp-query".equals(type) && !"application/ocsp-request".equals(type)) {
            call.reject("only time-stamp and OCSP requests may be sent");
            return;
        }
        new Thread(() -> {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(20000);
                c.setReadTimeout(20000);
                c.setInstanceFollowRedirects(true);
                if (body != null) {
                    c.setRequestMethod("POST");
                    c.setDoOutput(true);
                    c.setRequestProperty("Content-Type", type);
                    try (OutputStream out = c.getOutputStream()) {
                        out.write(Base64.decode(body, Base64.DEFAULT));
                    }
                }
                int code = c.getResponseCode();
                if (code < 200 || code >= 300) { call.reject(url + ": HTTP " + code); return; }
                try (InputStream in = c.getInputStream()) {
                    call.resolve(new JSObject().put("base64", b64(readStream(in, MAX_HTTP))));
                }
            } catch (Exception e) {
                call.reject(url + ": " + e.getMessage());
            } finally {
                if (c != null) c.disconnect();
            }
        }).start();
    }

    /* ------------------------------------------------------------ helpers */

    private List<JSObject> filesFromIntent(Intent intent) {
        List<JSObject> out = new ArrayList<>();
        List<Uri> uris = new ArrayList<>();
        String action = intent.getAction();
        if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) uris.add(intent.getData());
        else if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        for (Uri u : uris) {
            if (!outside(u)) continue;
            try {
                out.add(fileObject(u));
            } catch (Exception ignored) {
                // unreadable share: skip it
            }
        }
        return out;
    }

    /**
     * A document handed over by the system or another app: a content: address of another app's provider.
     * Never a file: path and never this app's own provider — another app could otherwise make UstaPDF read
     * its own private files (settings, kept keys) and show or share them.
     */
    private boolean outside(Uri u) {
        if (u == null || !"content".equals(u.getScheme())) return false;
        String authority = u.getAuthority();
        return authority != null && !authority.startsWith(getContext().getPackageName());
    }

    private JSObject fileObject(Uri u) throws IOException {
        return new JSObject().put("name", displayName(u)).put("uri", u.toString()).put("base64", b64(readAll(u)));
    }

    private void persist(Uri u) {
        try {
            getContext().getContentResolver().takePersistableUriPermission(u, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } catch (Exception e) {
            try {
                getContext().getContentResolver().takePersistableUriPermission(u, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (Exception ignored) {
                // provider does not offer persistable grants
            }
        }
    }

    private String displayName(Uri u) {
        try (Cursor c = getContext().getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getString(0);
        } catch (Exception ignored) {
            // fall through
        }
        String last = u.getLastPathSegment();
        return last != null ? last.substring(last.lastIndexOf('/') + 1) : "document.pdf";
    }

    private byte[] readAll(Uri u) throws IOException {
        try (InputStream in = getContext().getContentResolver().openInputStream(u)) {
            if (in == null) throw new IOException("no data");
            return readStream(in, Integer.MAX_VALUE);
        }
    }

    private static byte[] readStream(InputStream in, int max) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] chunk = new byte[65536];
        int n;
        while ((n = in.read(chunk)) > 0) {
            buf.write(chunk, 0, n);
            if (buf.size() > max) throw new IOException("response too large");
        }
        return buf.toByteArray();
    }

    private void write(Uri u, byte[] bytes) throws IOException {
        // "wt" truncates; providers write through their own temp files, so a failed write keeps the old file
        try (OutputStream out = getContext().getContentResolver().openOutputStream(u, "wt")) {
            if (out == null) throw new IOException("not writable");
            out.write(bytes);
        }
    }

    private static byte[] data(PluginCall call) {
        return Base64.decode(call.getString("base64", ""), Base64.DEFAULT);
    }

    private static String b64(byte[] bytes) {
        return Base64.encodeToString(bytes, Base64.NO_WRAP);
    }
}
