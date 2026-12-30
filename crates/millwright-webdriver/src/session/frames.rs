use crate::{invalid, json, references, text, Fault, Result, Session, Value};
impl Session {
    pub(super) async fn resolve_context(
        &self,
        frames: &[String],
        tokens: &[Value],
        value: &mut Value,
    ) -> Result<()> {
        let slot = &self.page.slot;
        let expression = format!("{}.map(window['{slot}'].context)", json!(tokens));
        let result=self.page.frame_call(frames,"Runtime.evaluate",json!({"expression":expression,"serializationOptions":{"serialization":"deep"},"objectGroup":slot})).await?;
        self.page
            .frame_call(
                frames,
                "Runtime.releaseObjectGroup",
                json!({"objectGroup":slot}),
            )
            .await?;
        let mut bind = String::new();
        for (index, token) in tokens.iter().enumerate() {
            let id = &result["result"]["deepSerializedValue"]["value"][index]["value"]["context"];
            if !id.is_string() {
                return Err(Fault::new("no such window"));
            }
            bind.push_str(&format!("window['{slot}'].bindContext({token},{id});"));
            references::bind_context(value, token, id);
        }
        self.page
            .frame_call(frames, "Runtime.evaluate", json!({"expression":bind}))
            .await?;
        Ok(())
    }

    pub(super) async fn frame_offset(
        &self,
        frames: &[String],
        value: &mut Value,
        clip: bool,
    ) -> Result<()> {
        for (depth, frame) in frames.iter().enumerate() {
            let parent = &frames[..depth];
            let owner = self
                .page
                .frame_call(parent, "DOM.getFrameOwner", json!({"frameId":frame}))
                .await?;
            let object = self
                .page
                .frame_call(
                    parent,
                    "DOM.resolveNode",
                    json!({"backendNodeId":owner["backendNodeId"]}),
                )
                .await?;
            let id = &object["object"]["objectId"];
            let offset=self.page.frame_call(parent,"Runtime.callFunctionOn",json!({"objectId":id,"functionDeclaration":"function(){this.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});const r=this.getBoundingClientRect(),s=getComputedStyle(this);return {x:r.x+this.clientLeft+parseFloat(s.paddingLeft)+(arguments[0]?scrollX:0),y:r.y+this.clientTop+parseFloat(s.paddingTop)+(arguments[0]?scrollY:0)}}","arguments":[{"value":clip && depth==0}],"returnByValue":true})).await;
            self.page
                .frame_call(parent, "Runtime.releaseObject", json!({"objectId":id}))
                .await?;
            let offset = offset?;
            for axis in ["x", "y"] {
                value[axis] = json!(
                    value[axis].as_f64().ok_or_else(invalid)?
                        + offset["result"]["value"][axis]
                            .as_f64()
                            .ok_or_else(invalid)?
                );
            }
        }
        Ok(())
    }
    pub(super) async fn switch_frame(&mut self, b: &Value) -> Result {
        match b.get("id").ok_or_else(invalid)? {
            Value::Null => self.frames.clear(),
            id if id.as_u64().is_some_and(|n| n <= 65535)
                || id[references::ELEMENT].is_string() =>
            {
                let owner = self.dom("frame", b, "", "").await?;
                let object = self.node(text(&owner[references::ELEMENT])?).await?;
                let result = self
                    .page
                    .frame_call(&self.frames, "DOM.describeNode", json!({"objectId":object}))
                    .await;
                self.page
                    .frame_call(
                        &self.frames,
                        "Runtime.releaseObject",
                        json!({"objectId":object}),
                    )
                    .await?;
                let frame = text(&result?["node"]["frameId"])
                    .map_err(|_| Fault::new("no such frame"))?
                    .to_owned();
                self.frames.push(frame);
            }
            _ => return Err(invalid()),
        }
        Ok(Value::Null)
    }
}
