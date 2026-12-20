package com.relaytasks

import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.TextView
import com.facebook.react.R
import com.facebook.react.ReactRootView
import com.facebook.react.bridge.ReactContext
import org.json.JSONArray
import org.json.JSONObject

// Only copied into a disposable native test build. No test operations in the shipped bridge.
internal object NativeChecks {
    private fun View.identify(id: String) = setTag(R.id.react_test_id, id)

    fun install(root: ReactRootView): FrameLayout {
        val container = FrameLayout(root.context)
        container.identify("secret-parent")
        container.contentDescription = "synthetic-control"
        root.addView(container, 1, 1)
        val variations = listOf(
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD,
            InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD,
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD,
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD,
            InputType.TYPE_CLASS_TEXT
        )
        variations.forEachIndexed { index, type ->
            val field = EditText(root.context)
            field.identify("secret-$index")
            field.setText("synthetic-control")
            field.setRawInputType(type)
            field.transformationMethod = if (index == 4) PasswordTransformationMethod.getInstance() else null
            container.addView(field)
        }
        container.addView(TextView(root.context).apply {
            identify("long-label")
            text = "x".repeat(2047) + "😀"
        })
        container.addView(EditText(root.context).apply {
            identify("long-value")
            setText("y".repeat(2049))
        })
        return container
    }

    fun verify(
        root: ReactRootView,
        container: FrameLayout,
        reactContext: ReactContext,
        read: () -> JSONArray,
        selectRoot: (View) -> ReactRootView,
        reject: (String, JSONObject, String) -> Unit,
        refusal: (() -> Unit) -> String
    ) {
        fun node(testID: String): JSONObject {
            val nodes = read()
            return (0 until nodes.length()).map { nodes.getJSONObject(it) }.single { it.opt("testID") == testID }
        }
        val before = node("secret-0")
        for (id in listOf("secret-parent") + (0..4).map { "secret-$it" }) {
            val secret = node(id)
            check(secret.getBoolean("secure") && !secret.has("text") && !secret.has("value"))
            for (op in listOf("fill", "press", "owners")) reject(op, secret, "SECURE")
        }
        check(!node("long-label").has("text") && !node("long-value").has("value"))
        val first = container.getChildAt(0) as EditText
        check(first.text.toString() == "synthetic-control")
        container.removeView(first)
        container.addView(first)
        reject("fill", before, "STALE_REF")
        check(node("secret-0").getString("element") != before.getString("element"))
        val label = find(container, "long-label") as TextView
        label.id = View.generateViewId()
        val raw = node("long-label")
        check(!raw.has("tag"))
        reject("owners", raw, "UNSUPPORTED")
        container.removeView(label)
        container.addView(TextView(root.context).apply { id = label.id; text = label.text; identify("long-label") })
        reject("press", raw, "STALE_REF")

        val button = find(root, "create") ?: error("create")
        val ref = node("create")
        val tag = ref.getInt("tag")
        reject("press", JSONObject(ref.toString()).put("tag", tag + 1), "STALE_REF")
        button.isEnabled = false
        try { reject("press", ref, "NOT_ACTIONABLE") } finally { button.isEnabled = true }
        first.identify("create")
        try { reject("press", ref, "AMBIGUOUS") } finally { first.identify("secret-0") }
        button.identify("renamed")
        try { reject("press", ref, "STALE_REF") } finally { button.identify("create") }
        reject("press", ref, "STALE_REF")
        check(refusal { selectRoot(first) } == "NO_ROOT")
        val other = object : ReactRootView(root.context) {
            override fun isViewAttachedToReactInstance() = true
            override fun getCurrentReactContext() = reactContext
        }
        container.addView(other)
        try {
            check(refusal { selectRoot(root) } == "AMBIGUOUS_ROOT")
            check(selectRoot(other) === other)
        } finally { container.removeView(other) }
        check(selectRoot(root) === root)
        reject("press", ref, "STALE_REF")
    }

    fun find(view: View, id: String): View? {
        if (view.getTag(R.id.react_test_id) == id) return view
        if (view is ViewGroup) for (i in 0 until view.childCount) find(view.getChildAt(i), id)?.let { return it }
        return null
    }
}
