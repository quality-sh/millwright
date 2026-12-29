use crate::{invalid, json, references, text, Fault, Result, Session, Value};
impl Session {
    pub(super) async fn frame_offset(&self, frames: &[String], value: &mut Value) -> Result<()> {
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
            let offset=self.page.frame_call(parent,"Runtime.callFunctionOn",json!({"objectId":id,"functionDeclaration":"function(){this.scrollIntoView({block:'nearest',inline:'nearest'});const r=this.getBoundingClientRect();return {x:r.x+this.clientLeft,y:r.y+this.clientTop}}","returnByValue":true})).await;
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
                self.page.enable_frames(&self.frames).await?;
                let mut path = self.frames.clone();
                path.push(frame);
                self.page.enable_frames(&path).await?;
                self.frames = path;
            }
            _ => return Err(invalid()),
        }
        Ok(Value::Null)
    }
}
