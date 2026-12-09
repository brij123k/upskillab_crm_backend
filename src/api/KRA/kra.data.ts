import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Kra } from 'src/schema/kra.schema';

export class KraData {
  constructor(
    @InjectModel(Kra.name)
    private readonly model: Model<Kra>,
  ) {}

  create(data: any) {
    return this.model.create(data);
  }

  findAll() {
    return this.model.find().populate('roleId', 'name').sort({ createdAt: -1 });
  }

  findById(id: string) {
    return this.model.findById(id).populate('roleId', 'name');
  }

  findByRoleId(roleId: string) {
    // Cast explicitly: with the installed mongoose / @nestjs/mongoose versions a
    // `type: Types.ObjectId` prop can compile to Mixed, and then a string id
    // never matches the stored ObjectId (every role looked "not configured").
    const id = Types.ObjectId.isValid(String(roleId)) ? new Types.ObjectId(String(roleId)) : roleId;
    return this.model.findOne({ roleId: id }).populate('roleId', 'name');
  }

  upsertByRoleId(roleId: string, data: any) {
    return this.model.findOneAndUpdate(
      { roleId: new Types.ObjectId(roleId) },
      { $set: { ...data, roleId: new Types.ObjectId(roleId) } },
      { new: true, upsert: true, runValidators: true },
    ).populate('roleId', 'name');
  }

  update(id: string, data: any) {
    return this.model.findByIdAndUpdate(id, data, { new: true, runValidators: true }).populate('roleId', 'name');
  }

  delete(id: string) {
    return this.model.findByIdAndDelete(id);
  }
}
