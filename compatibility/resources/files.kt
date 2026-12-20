    @ReactMethod
    fun labFile(action: String, value: String, promise: Promise) {
        try {
            val dir = java.io.File(reactApplicationContext.filesDir, "rnbox-lab-LAB_NONCE")
            val file = java.io.File(dir, "probe")
            when (action) {
                "write" -> {
                    check(dir.isDirectory || dir.mkdir())
                    file.writeText(value)
                }
                "clear" -> {
                    if (file.exists()) check(file.delete())
                    if (dir.exists()) check(dir.delete())
                }
                "read" -> Unit
                else -> error("Unknown probe")
            }
            promise.resolve(if (file.exists()) file.readText() else null)
        } catch (_: Exception) {
            promise.reject("LAB_FILE", "File probe failed")
        }
    }
