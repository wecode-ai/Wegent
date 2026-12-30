#include <jni.h>
#include "WWTranscript.h"

#define METHOD(name) Java_com_wecode_transcript_TranscriptDecoder_##name

JNIEXPORT jlong JNICALL METHOD(createReader)(JNIEnv *env, jobject self) {
    return (jlong)(intptr_t)ww_transcript_create();
}

JNIEXPORT jbyteArray JNICALL METHOD(readBlock)(JNIEnv *env, jobject self, jlong handle,
                                               jbyteArray data, jboolean final) {
    WWTranscript *reader = (WWTranscript *)(intptr_t)handle;
    jsize length = data ? (*env)->GetArrayLength(env, data) : 0;
    jbyte *bytes = data ? (*env)->GetByteArrayElements(env, data, NULL) : NULL;
    if (data && !bytes) return NULL;
    bool ok = ww_transcript_read(reader, (const uint8_t *)bytes, (size_t)length, final);
    if (bytes) (*env)->ReleaseByteArrayElements(env, data, bytes, JNI_ABORT);
    if (!ok) return NULL;
    jsize size = (jsize)ww_transcript_size(reader);
    jbyteArray result = (*env)->NewByteArray(env, size);
    if (result && size) {
        (*env)->SetByteArrayRegion(env, result, 0, size, (const jbyte *)ww_transcript_data(reader));
    }
    return result;
}

JNIEXPORT jboolean JNICALL METHOD(hasMore)(JNIEnv *env, jobject self, jlong handle) {
    return ww_transcript_more((WWTranscript *)(intptr_t)handle);
}

JNIEXPORT jboolean JNICALL METHOD(isPlain)(JNIEnv *env, jobject self, jlong handle) {
    return ww_transcript_plain((WWTranscript *)(intptr_t)handle);
}

JNIEXPORT void JNICALL METHOD(destroyReader)(JNIEnv *env, jobject self, jlong handle) {
    ww_transcript_destroy((WWTranscript *)(intptr_t)handle);
}
