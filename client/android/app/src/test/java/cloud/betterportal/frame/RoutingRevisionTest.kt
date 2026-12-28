package cloud.betterportal.frame

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RoutingRevisionTest {
    @Test fun failedRoutingDoesNotConsumeTheSuccessfulRetryKey() {
        assertNull(appliedRoutingRevision(null))
        val report = JSONObject().put("state", "error").put("revision", "r1")
        assertNull(appliedRoutingRevision(report))
        report.put("state", "applied")
        assertEquals("r1", appliedRoutingRevision(report))
        for (invalid in listOf(JSONObject.NULL, "", "null", " ")) {
            assertNull(appliedRoutingRevision(report.put("revision", invalid)))
        }
        report.remove("revision")
        assertNull(appliedRoutingRevision(report))
    }
}
