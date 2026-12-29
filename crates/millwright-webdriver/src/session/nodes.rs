use crate::{json, Fault, Result, Session, Value};

impl Session {
    pub(super) async fn node(&self, id: &str) -> Result {
        let expression = format!(
            "window['{}']({},'node',{{}},{}).then(r=>r.value)",
            self.page.slot,
            json!([]),
            json!(id)
        );
        let node = self
            .page
            .frame_call(
                &self.frames,
                "Runtime.evaluate",
                json!({"expression":expression,"awaitPromise":true}),
            )
            .await?;
        if !node["result"]["objectId"].is_string() {
            return Err(Fault::new("stale element reference"));
        }
        Ok(node["result"]["objectId"].clone())
    }

    pub(super) async fn inspect(&self, id: &str, op: &str) -> Result {
        let root = self
            .dom(
                if op == "shadow" { "shadow" } else { "rect" },
                &json!({}),
                id,
                "",
            )
            .await?;
        if op == "shadow" && !root.is_null() {
            return Ok(root);
        }
        let object = self.node(id).await?;
        let result = if op == "shadow" {
            self.closed_root(&object).await
        } else {
            self.accessible(&object, op).await
        };
        self.page
            .frame_call(
                &self.frames,
                "Runtime.releaseObject",
                json!({"objectId":object}),
            )
            .await?;
        result
    }

    async fn accessible(&self, object: &Value, op: &str) -> Result {
        let tree = self
            .page
            .frame_call(
                &self.frames,
                "Accessibility.getPartialAXTree",
                json!({"objectId":object,"fetchRelatives":false}),
            )
            .await?;
        let key = if op == "computedrole" { "role" } else { "name" };
        Ok(json!(tree["nodes"][0][key]["value"].as_str().unwrap_or("")))
    }

    async fn closed_root(&self, object: &Value) -> Result {
        let desc = self
            .page
            .frame_call(
                &self.frames,
                "DOM.describeNode",
                json!({"objectId":object,"depth":1,"pierce":true}),
            )
            .await?;
        let backend = desc["node"]["shadowRoots"]
            .as_array()
            .and_then(|roots| roots.iter().find(|r| r["shadowRootType"] == "closed"))
            .ok_or_else(|| Fault::new("no such shadow root"))?;
        let root = self
            .page
            .frame_call(
                &self.frames,
                "DOM.resolveNode",
                json!({"backendNodeId":backend["backendNodeId"]}),
            )
            .await?;
        let id = &root["object"]["objectId"];
        let register = format!(
            "function(){{return window['{}']([],'registerShadow',this)}}",
            self.page.slot
        );
        let reply=self.page.frame_call(&self.frames,"Runtime.callFunctionOn",json!({"objectId":id,"functionDeclaration":register,"awaitPromise":true,"returnByValue":true})).await;
        self.page
            .frame_call(
                &self.frames,
                "Runtime.releaseObject",
                json!({"objectId":id}),
            )
            .await?;
        self.refs
            .result(&self.page.handle, &self.frames, &reply?["result"]["value"])
    }
}
