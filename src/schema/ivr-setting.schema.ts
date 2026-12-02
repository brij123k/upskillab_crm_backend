import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

/**
 * Single document (key "default") holding the IVR number applied to every
 * IVR-registered employee from the Users page. Click to call falls back to it
 * when an employee has no number of their own, and to env CALLERID after that.
 */
@Schema({ timestamps: true, collection: 'ivr_settings' })
export class IvrSetting extends Document {
  @Prop({ required: true, unique: true, default: 'default' })
  key: string;

  /** Smartflo "my_number" id (what PATCH /user caller_id expects). */
  @Prop()
  callerId: string;

  /** The DID itself, e.g. +917964440167 (what click_to_call caller_id expects). */
  @Prop()
  did: string;

  @Prop()
  alias: string;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  appliedBy: Types.ObjectId;

  @Prop()
  appliedAt: Date;

  /** Result of the last bulk apply, shown on the page. */
  @Prop({ type: Object })
  lastResult: Record<string, any>;
}

export const IvrSettingSchema = SchemaFactory.createForClass(IvrSetting);
