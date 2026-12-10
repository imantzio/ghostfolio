import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Min
} from 'class-validator';

export class SaveAnalysisDocumentDto {
  @IsIn(['SCRIPT', 'LAYOUT'])
  public kind: 'SCRIPT' | 'LAYOUT';

  @IsString()
  @Length(1, 120)
  public name: string;

  @IsObject()
  public content: Record<string, unknown>;

  @IsInt()
  @IsOptional()
  @Min(1)
  public version?: number;
}
